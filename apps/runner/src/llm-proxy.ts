import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

const ALLOWED_PATH = '/v1/complete';
const OUTBOUND_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export interface LlmProxyOptions {
  gatewayUrl: string;
  sandboxToken: string;
  mode: 'unix' | 'tcp';
  socketPath?: string;
  allowedGatewayOrigins?: readonly string[];
}

export interface LlmProxy {
  socketPath?: string;
  port?: number;
  close(): Promise<void>;
}

function parseGatewayUrl(rawUrl: string, allowedOrigins?: readonly string[]): URL {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error('llmGatewayUrl 格式不合法');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`llmGatewayUrl 必须使用 http 或 https 协议：${target.protocol}`);
  }
  if (target.username !== '' || target.password !== '') {
    throw new Error('llmGatewayUrl 不能包含用户名或密码');
  }
  if (allowedOrigins && allowedOrigins.length > 0 && !allowedOrigins.includes(target.origin)) {
    throw new Error(`llmGatewayUrl 不在允许的网关白名单内：${target.origin}`);
  }
  return target;
}

function rejectResponse(response: ServerResponse, status: number, message: string): void {
  if (response.writableEnded || response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { message } }));
}

function forward(
  target: URL,
  sandboxToken: string,
  request: IncomingMessage,
  response: ServerResponse,
  activeOutbounds: Set<ClientRequest>,
): void {
  const isHttps = target.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;

  const outbound = requestFn(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      timeout: OUTBOUND_TIMEOUT_MS,
      headers: {
        'content-type': 'application/json',
        accept: 'application/x-ndjson',
        authorization: `Bearer ${sandboxToken}`,
      },
    },
    (upstream) => {
      if (response.writableEnded || response.destroyed) {
        upstream.resume();
        return;
      }
      response.writeHead(upstream.statusCode ?? 502, {
        'content-type': upstream.headers['content-type'] ?? 'application/x-ndjson',
        'cache-control': 'no-store',
      });
      upstream.on('error', () => {
        if (!response.writableEnded) response.destroy();
      });
      upstream.pipe(response);
    },
  );

  activeOutbounds.add(outbound);
  const cleanupOutbound = (): void => {
    activeOutbounds.delete(outbound);
  };
  outbound.on('close', cleanupOutbound);

  outbound.on('timeout', () => {
    outbound.destroy(new Error('LLM gateway timeout'));
  });
  outbound.on('error', () => {
    cleanupOutbound();
    rejectResponse(response, 502, 'LLM 网关不可达');
  });

  response.on('close', () => {
    if (!response.writableEnded) {
      outbound.destroy();
    }
  });

  let receivedBytes = 0;
  let abortedForSize = false;
  request.on('data', (chunk: Buffer | string) => {
    if (abortedForSize) return;
    const size = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
    receivedBytes += size;
    if (receivedBytes > MAX_REQUEST_BODY_BYTES) {
      abortedForSize = true;
      outbound.destroy();
      rejectResponse(response, 413, '请求体超过 4MB 上限');
      request.resume();
      return;
    }
    if (!outbound.destroyed) {
      outbound.write(chunk);
    }
  });
  request.on('end', () => {
    if (!abortedForSize && !outbound.destroyed) {
      outbound.end();
    }
  });
  request.on('error', () => {
    outbound.destroy();
    rejectResponse(response, 400, 'bad request');
  });
}

export async function startLlmProxy(options: LlmProxyOptions): Promise<LlmProxy> {
  const target = parseGatewayUrl(options.gatewayUrl, options.allowedGatewayOrigins);
  const activeOutbounds = new Set<ClientRequest>();

  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== ALLOWED_PATH) {
      rejectResponse(response, 404, 'not found');
      request.resume();
      return;
    }
    const contentLength = Number(request.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
      rejectResponse(response, 413, '请求体超过 4MB 上限');
      request.resume();
      return;
    }
    forward(target, options.sandboxToken, request, response, activeOutbounds);
  });

  if (options.mode === 'unix') {
    const socketPath = options.socketPath;
    if (!socketPath) throw new Error('unix 模式需要 socketPath');
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    rmSync(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Best effort; sandbox access is governed by the bind mount.
    }
    return {
      socketPath,
      close: async () => closeServer(server, activeOutbounds, socketPath),
    };
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await closeServer(server, activeOutbounds);
    throw new Error('无法获取 LLM 代理端口');
  }
  return {
    port: address.port,
    close: async () => closeServer(server, activeOutbounds),
  };
}

async function closeServer(
  server: Server,
  activeOutbounds: Set<ClientRequest>,
  socketPath?: string,
): Promise<void> {
  for (const outbound of activeOutbounds) {
    outbound.destroy();
  }
  activeOutbounds.clear();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  if (socketPath) {
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // Socket may already be gone.
    }
  }
}

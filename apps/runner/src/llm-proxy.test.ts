import { createServer, type RequestListener, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startLlmProxy, type LlmProxy } from './llm-proxy';

const servers: Server[] = [];
const proxies: LlmProxy[] = [];

afterEach(async () => {
  while (proxies.length > 0) {
    const proxy = proxies.pop();
    if (proxy) await proxy.close().catch(() => undefined);
  }
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

async function startUpstream(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}/internal/sandbox/llm`;
}

describe('startLlmProxy', () => {
  it('validates gateway protocol and optional origin allowlist', async () => {
    await expect(
      startLlmProxy({
        gatewayUrl: 'file:///etc/passwd',
        sandboxToken: 'token-1234567890abcdef',
        mode: 'tcp',
      }),
    ).rejects.toThrow(/http 或 https/);

    await expect(
      startLlmProxy({
        gatewayUrl: 'http://127.0.0.1:4000/internal/sandbox/llm',
        sandboxToken: 'token-1234567890abcdef',
        mode: 'tcp',
        allowedGatewayOrigins: ['http://127.0.0.1:9999'],
      }),
    ).rejects.toThrow(/白名单/);
  });

  it('forwards /v1/complete with Bearer token and blocks other paths', async () => {
    let seenAuth = '';
    const gatewayUrl = await startUpstream((req, res) => {
      seenAuth = req.headers.authorization ?? '';
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(`${JSON.stringify({ type: 'done', output: 'ok' })}\n`);
    });

    const proxy = await startLlmProxy({
      gatewayUrl,
      sandboxToken: 'sbx-secret-token-123456',
      mode: 'tcp',
    });
    proxies.push(proxy);

    const badPath = await fetch(`http://127.0.0.1:${proxy.port}/other`, { method: 'POST' });
    expect(badPath.status).toBe(404);

    const ok = await fetch(`http://127.0.0.1:${proxy.port}/v1/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'j1' }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('"output":"ok"');
    expect(seenAuth).toBe('Bearer sbx-secret-token-123456');
  });

  it('closes cleanly without crashing when upstream aborts mid-stream', async () => {
    const gatewayUrl = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ type: 'delta', text: 'part1' })}\n`);
      setTimeout(() => res.destroy(), 20);
    });

    const proxy = await startLlmProxy({
      gatewayUrl,
      sandboxToken: 'sbx-secret-token-123456',
      mode: 'tcp',
    });
    proxies.push(proxy);

    const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/complete`, {
      method: 'POST',
      body: '{}',
    });
    expect(response.status).toBe(200);
    await response.text().catch(() => undefined);
    await proxy.close();
  });
});

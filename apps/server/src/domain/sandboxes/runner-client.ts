import {
  isMetadataHost,
  type SandboxMount,
  type SandboxNetwork,
  type SandboxResources,
  type SandboxTools,
} from '@autosdd/shared';
import type { AppConfig } from '../../config';
import { AppError } from '../../http/errors';

const ERROR_BODY_LIMIT = 4096;
const ERROR_MESSAGE_LIMIT = 300;
const MAX_NDJSON_LINE_BUFFER = 4 * 1024 * 1024;

export interface RunnerTarget {
  endpoint: string;
  token: string;
}

export interface RunnerHealth {
  ok: true;
  version: string;
  driver: 'bwrap' | 'mock';
  capacity: number;
  activeSandboxes: number;
}

export interface RunnerSandboxSpec {
  rootfsRef: string;
  resources: SandboxResources;
  network: SandboxNetwork;
  tools: SandboxTools;
  mounts?: SandboxMount[];
  ttlSeconds: number;
  env: string[];
}

export interface RunnerCreateInput {
  sandboxId: string;
  runId: string;
  taskId: string;
  spec: RunnerSandboxSpec;
  llmGatewayUrl: string;
  sandboxToken: string;
}

export interface RunnerCreateResult {
  sandboxId: string;
  workspaceRef: string;
  rootfsRef: string;
  driver: 'bwrap' | 'mock';
  expiresAt: string;
}

export interface RunnerExecInput {
  jobId: string;
  stepKey: string;
  stepName: string;
  agentName: string;
  systemPrompt: string;
  userPrompt: string;
  model: {
    modelId: string;
    maxTokens: number;
  };
  timeoutSeconds: number;
}

export type RunnerExecEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      output: string;
      inputTokens: number | null;
      outputTokens: number | null;
      model: string;
    }
  | { type: 'error'; code?: string; message: string };

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function sanitize(value: string, secrets: readonly (string | undefined)[]): string {
  let result = value;
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join('[redacted]');
  }
  return result;
}

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(400, 'SANDBOX_HOST_INVALID', '沙箱主机地址格式不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(400, 'SANDBOX_HOST_INVALID', '沙箱主机地址必须是 http(s)');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new AppError(400, 'SANDBOX_HOST_INVALID', '沙箱主机地址不能包含凭据、查询参数或锚点');
  }
  if (isMetadataHost(parsed.hostname)) {
    throw new AppError(400, 'SANDBOX_HOST_INVALID', '沙箱主机地址不允许指向本机元数据地址');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function parseErrorPayload(raw: string): string {
  const text = raw.trim().slice(0, ERROR_BODY_LIMIT);
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string') return truncate(parsed.error, ERROR_MESSAGE_LIMIT);
    if (parsed.error?.message) return truncate(parsed.error.message, ERROR_MESSAGE_LIMIT);
    if (parsed.message) return truncate(parsed.message, ERROR_MESSAGE_LIMIT);
  } catch {
    // Runner proxies may return plain text.
  }
  return truncate(text, ERROR_MESSAGE_LIMIT);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return (await response.text().catch(() => '')).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = '';
  let read = 0;
  try {
    while (read < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, Math.min(value.byteLength, maxBytes - read));
      read += take.byteLength;
      result += decoder.decode(take, { stream: true });
      if (read >= maxBytes) break;
    }
    result += decoder.decode();
    return result;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const consume = (line: string): unknown | undefined => {
    const text = line.trim();
    if (!text) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const parsed = consume(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
        if (parsed !== undefined) yield parsed;
        newlineIndex = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_NDJSON_LINE_BUFFER) {
        throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱事件流单行超过 4MB 上限');
      }
    }

    buffer += decoder.decode();
    const parsed = consume(buffer);
    if (parsed !== undefined) yield parsed;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function buildRequestSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
}

export class RunnerClient {
  constructor(private readonly config: AppConfig) {}

  async health(target: RunnerTarget): Promise<RunnerHealth> {
    const payload = await this.requestJson(target, '/health', {
      method: 'GET',
      timeoutMs: this.config.sandboxRequestTimeoutSeconds * 1000,
    });
    if (
      !isRecord(payload) ||
      payload.ok !== true ||
      (payload.driver !== 'bwrap' && payload.driver !== 'mock')
    ) {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱运行器返回了无法识别的健康检查响应');
    }
    return {
      ok: true,
      version: typeof payload.version === 'string' ? payload.version : 'unknown',
      driver: payload.driver,
      capacity: asNumberOrNull(payload.capacity) ?? 0,
      activeSandboxes: asNumberOrNull(payload.activeSandboxes) ?? 0,
    };
  }

  async createSandbox(
    target: RunnerTarget,
    input: RunnerCreateInput,
    signal?: AbortSignal,
  ): Promise<RunnerCreateResult> {
    const payload = await this.requestJson(target, '/v1/sandboxes', {
      method: 'POST',
      body: input,
      timeoutMs: this.config.sandboxRequestTimeoutSeconds * 1000,
      signal,
      extraSecrets: [input.sandboxToken],
    });
    if (
      !isRecord(payload) ||
      typeof payload.workspaceRef !== 'string' ||
      typeof payload.rootfsRef !== 'string' ||
      typeof payload.expiresAt !== 'string' ||
      (payload.driver !== 'bwrap' && payload.driver !== 'mock')
    ) {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱运行器返回了无法识别的创建响应');
    }
    return {
      sandboxId: typeof payload.sandboxId === 'string' ? payload.sandboxId : input.sandboxId,
      workspaceRef: payload.workspaceRef,
      rootfsRef: payload.rootfsRef,
      driver: payload.driver,
      expiresAt: payload.expiresAt,
    };
  }

  async exec(
    target: RunnerTarget,
    sandboxId: string,
    input: RunnerExecInput,
    signal: AbortSignal,
    onEvent: (event: RunnerExecEvent) => void,
  ): Promise<Extract<RunnerExecEvent, { type: 'done' }>> {
    const response = await this.fetchRunner(
      target,
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal,
      },
    );

    if (!response.ok) {
      const raw = await readBoundedText(response, ERROR_BODY_LIMIT).catch(() => '');
      const detail = sanitize(parseErrorPayload(raw), [target.token]);
      throw new AppError(
        502,
        'SANDBOX_RUNNER_ERROR',
        `沙箱运行器返回 ${response.status}${detail ? `：${detail}` : ''}`,
      );
    }
    if (!response.body) {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱运行器未返回作业事件流');
    }

    let done: Extract<RunnerExecEvent, { type: 'done' }> | undefined;
    for await (const raw of readNdjson(response.body)) {
      if (!isRecord(raw) || typeof raw.type !== 'string') continue;
      if (raw.type === 'delta' && typeof raw.text === 'string' && raw.text.length > 0) {
        onEvent({ type: 'delta', text: raw.text });
        continue;
      }
      if (raw.type === 'error') {
        const message = sanitize(
          typeof raw.message === 'string' ? raw.message : '沙箱作业失败',
          [target.token],
        );
        throw new AppError(
          502,
          typeof raw.code === 'string' ? raw.code : 'SANDBOX_JOB_FAILED',
          message,
        );
      }
      if (raw.type === 'done') {
        const output = typeof raw.output === 'string' ? raw.output : '';
        done = {
          type: 'done',
          output,
          inputTokens: asNumberOrNull(raw.inputTokens),
          outputTokens: asNumberOrNull(raw.outputTokens),
          model: typeof raw.model === 'string' ? raw.model : input.model.modelId,
        };
        onEvent(done);
      }
    }

    if (!done) {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱作业事件流意外结束');
    }
    return done;
  }

  async stopSandbox(target: RunnerTarget, sandboxId: string, timeoutMs?: number): Promise<void> {
    const response = await this.fetchRunner(
      target,
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
      {
        method: 'DELETE',
        signal: AbortSignal.timeout(timeoutMs ?? this.config.sandboxRequestTimeoutSeconds * 1000),
      },
    );
    if (!response.ok && response.status !== 404) {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', `停止沙箱失败（HTTP ${response.status}）`);
    }
  }

  private async requestJson(
    target: RunnerTarget,
    path: string,
    options: {
      method: string;
      body?: unknown;
      timeoutMs: number;
      signal?: AbortSignal;
      extraSecrets?: readonly (string | undefined)[];
    },
  ): Promise<unknown> {
    const secrets = [target.token, ...(options.extraSecrets ?? [])];
    const response = await this.fetchRunner(
      target,
      path,
      {
        method: options.method,
        headers:
          options.body === undefined ? {} : { 'content-type': 'application/json' },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: buildRequestSignal(options.timeoutMs, options.signal),
      },
      secrets,
    );

    if (!response.ok) {
      const raw = await readBoundedText(response, ERROR_BODY_LIMIT).catch(() => '');
      const detail = sanitize(parseErrorPayload(raw), secrets);
      throw new AppError(
        502,
        'SANDBOX_RUNNER_ERROR',
        `沙箱运行器返回 ${response.status}${detail ? `：${detail}` : ''}`,
      );
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new AppError(502, 'SANDBOX_RUNNER_ERROR', '沙箱运行器返回了非 JSON 响应');
    }
  }

  private async fetchRunner(
    target: RunnerTarget,
    path: string,
    init: RequestInit,
    secrets: readonly (string | undefined)[] = [target.token],
  ): Promise<Response> {
    const endpoint = normalizeEndpoint(target.endpoint);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${target.token}`);
    headers.set('accept', 'application/json, application/x-ndjson');

    try {
      const response = await fetch(`${endpoint}${path}`, {
        ...init,
        headers,
        redirect: 'error',
      });
      return response;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const message = sanitize(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      throw new AppError(
        502,
        'SANDBOX_RUNNER_UNAVAILABLE',
        `无法连接沙箱运行器：${truncate(message, ERROR_MESSAGE_LIMIT)}`,
      );
    }
  }
}

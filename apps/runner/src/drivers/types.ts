import { spawn } from 'node:child_process';
import type { ExecInput, ExecResult } from '../protocol';

const STDERR_LIMIT = 8000;
const MAX_STDOUT_BUFFER = 4 * 1024 * 1024;

export interface SandboxResources {
  cpu: number;
  memoryMb: number;
  pids: number;
  diskMb: number;
  tmpfsMb: number;
}

export interface SandboxContext {
  sandboxId: string;
  workspaceDir: string;
  runDir: string;
  spec: {
    rootfsRef: string;
    resources: SandboxResources;
    network: { mode: 'none' | 'llm-proxy' | 'proxy'; allowlist: string[] };
    mounts: Array<{ source: string; target: string; mode: 'ro' | 'rw' }>;
    env: string[];
  };
  llm: { socketPath?: string; port?: number };
}

export type RuntimeEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      output: string;
      inputTokens: number | null;
      outputTokens: number | null;
      model: string;
    }
  | { type: 'error'; code?: string; message: string };

export interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  input: ExecInput;
  signal: AbortSignal;
  onEvent: (event: RuntimeEvent) => void;
  detached?: boolean;
}

export interface SandboxDriver {
  readonly kind: 'bwrap' | 'mock';
  create(context: SandboxContext): Promise<void>;
  exec(
    context: SandboxContext,
    input: ExecInput,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<ExecResult>;
  stop(context: SandboxContext): Promise<void>;
}

export class RuntimeProcessError extends Error {
  readonly code: string;

  constructor(message: string, code = 'SANDBOX_JOB_FAILED') {
    super(message);
    this.code = code;
  }
}

function parseEvent(line: string): RuntimeEvent | undefined {
  const text = line.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.type === 'delta' && typeof record.text === 'string') {
      return { type: 'delta', text: record.text };
    }
    if (record.type === 'done' && typeof record.output === 'string') {
      return {
        type: 'done',
        output: record.output,
        inputTokens: typeof record.inputTokens === 'number' ? record.inputTokens : null,
        outputTokens: typeof record.outputTokens === 'number' ? record.outputTokens : null,
        model: typeof record.model === 'string' ? record.model : '',
      };
    }
    if (record.type === 'error') {
      return {
        type: 'error',
        code: typeof record.code === 'string' ? record.code : undefined,
        message: typeof record.message === 'string' ? record.message : '沙箱运行时失败',
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function tail(value: string): string {
  const text = value.trim();
  if (!text) return '';
  return text.length > STDERR_LIMIT ? text.slice(-STDERR_LIMIT) : text;
}

function terminateChild(pid: number | undefined, detached: boolean, killFallback: () => void): void {
  if (detached && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to direct child kill.
    }
  }
  killFallback();
}

export function runAgentProcess(options: ProcessOptions): Promise<ExecResult> {
  if (options.signal.aborted) {
    const abortError = new Error('沙箱作业已取消');
    abortError.name = 'AbortError';
    return Promise.reject(abortError);
  }

  return new Promise((resolve, reject) => {
    const detached = options.detached === true;
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    let stderr = '';
    let done: Extract<RuntimeEvent, { type: 'done' }> | undefined;
    let runtimeError: { message: string; code?: string } | undefined;
    let timedOut = false;
    let bufferOverflow = false;
    let settled = false;

    const kill = (): void => {
      terminateChild(child.pid, detached, () => {
        child.kill('SIGKILL');
      });
    };

    const timeoutMs = Math.max(1, options.input.timeoutSeconds) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      kill();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const consume = (line: string): void => {
      const event = parseEvent(line);
      if (!event) return;
      if (event.type === 'done') done = event;
      if (event.type === 'error') {
        runtimeError = { message: event.message, code: event.code };
        return;
      }
      options.onEvent(event);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (bufferOverflow) return;
      stdoutBuffer += chunk;
      let index = stdoutBuffer.indexOf('\n');
      while (index !== -1) {
        consume(stdoutBuffer.slice(0, index));
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        index = stdoutBuffer.indexOf('\n');
      }
      if (stdoutBuffer.length > MAX_STDOUT_BUFFER) {
        bufferOverflow = true;
        stdoutBuffer = '';
        kill();
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = tail(`${stderr}${chunk}`);
    });

    child.on('error', (error) => fail(error));

    child.on('close', (code) => {
      if (settled) return;
      if (!bufferOverflow) consume(stdoutBuffer);
      cleanup();
      if (bufferOverflow) {
        fail(new RuntimeProcessError('沙箱输出单行超过最大缓冲限制（4MB）', 'SANDBOX_OUTPUT_LIMIT'));
        return;
      }
      if (options.signal.aborted && !timedOut) {
        const abortError = new Error('沙箱作业已取消');
        abortError.name = 'AbortError';
        fail(abortError);
        return;
      }
      if (timedOut) {
        fail(new RuntimeProcessError(`沙箱作业超时（${options.input.timeoutSeconds}s）`, 'SANDBOX_TIMEOUT'));
        return;
      }
      if (runtimeError) {
        fail(new RuntimeProcessError(runtimeError.message, runtimeError.code));
        return;
      }
      if (!done) {
        const detail = stderr ? `：${stderr}` : '';
        fail(
          new RuntimeProcessError(
            `沙箱运行时未返回产物（exit ${code ?? 'null'}）${detail}`,
            'SANDBOX_NO_OUTPUT',
          ),
        );
        return;
      }
      settled = true;
      resolve({
        exitCode: code ?? 0,
        output: done.output,
        inputTokens: done.inputTokens,
        outputTokens: done.outputTokens,
        model: done.model || options.input.model.modelId,
      });
    });
  });
}

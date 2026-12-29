import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerConfig } from './config';
import type {
  CreateSandboxInput,
  CreateSandboxResult,
  ExecInput,
  ExecResult,
} from './protocol';
import { startLlmProxy, type LlmProxy } from './llm-proxy';
import {
  RuntimeProcessError,
  type RuntimeEvent,
  type SandboxContext,
  type SandboxDriver,
} from './drivers/types';

export class RunnerError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface SandboxRecord {
  input: CreateSandboxInput;
  context: SandboxContext;
  proxy: LlmProxy;
  createdAt: number;
  expiresAt: number;
  running: boolean;
  controller?: AbortController;
  runningPromise?: Promise<ExecResult>;
}

interface RunnerManagerDeps {
  config: RunnerConfig;
  driver: SandboxDriver;
  logger: {
    info(payload: Record<string, unknown>, message?: string): void;
    warn(payload: Record<string, unknown>, message?: string): void;
    error(payload: Record<string, unknown>, message?: string): void;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RunnerManager {
  private readonly records = new Map<string, SandboxRecord>();
  private readonly creating = new Map<string, Promise<unknown>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private cleanupTimer: NodeJS.Timeout | undefined;
  private closing = false;

  constructor(private readonly deps: RunnerManagerDeps) {}

  start(): void {
    this.sweepStaleDirectories();
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpired();
    }, this.deps.config.cleanupIntervalMs);
    this.cleanupTimer.unref();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.creating.size > 0) {
      await Promise.allSettled([...this.creating.values()]);
    }
    const ids = [...this.records.keys()];
    await Promise.all(ids.map((id) => this.stop(id).catch(() => undefined)));
    if (this.stopping.size > 0) {
      await Promise.allSettled([...this.stopping.values()]);
    }
  }

  health(): {
    version: string;
    driver: string;
    capacity: number;
    activeSandboxes: number;
  } {
    return {
      version: this.deps.config.version,
      driver: this.deps.driver.kind,
      capacity: this.deps.config.capacity,
      activeSandboxes: this.records.size + this.creating.size,
    };
  }

  get driverKind(): 'bwrap' | 'mock' {
    return this.deps.driver.kind;
  }

  async create(input: CreateSandboxInput): Promise<CreateSandboxResult> {
    if (this.closing) {
      throw new RunnerError(503, 'RUNNER_CLOSING', '运行器正在关闭');
    }
    if (
      this.records.has(input.sandboxId) ||
      this.creating.has(input.sandboxId) ||
      this.stopping.has(input.sandboxId)
    ) {
      throw new RunnerError(409, 'SANDBOX_EXISTS', '沙箱已存在或正在变更状态');
    }
    const occupied = this.records.size + this.creating.size + this.stopping.size;
    if (occupied >= this.deps.config.capacity) {
      throw new RunnerError(409, 'RUNNER_AT_CAPACITY', '运行器沙箱容量已满');
    }

    const work = this.createInternal(input);
    this.creating.set(input.sandboxId, work);
    try {
      return await work;
    } finally {
      this.creating.delete(input.sandboxId);
    }
  }

  private async createInternal(input: CreateSandboxInput): Promise<CreateSandboxResult> {
    const ttlSeconds = Math.min(
      input.spec.ttlSeconds,
      this.deps.config.maxSandboxTtlSeconds,
    );
    const sandboxDir = this.sandboxDir(input.sandboxId);
    const workspaceDir = join(sandboxDir, 'workspace');
    const runDir = join(sandboxDir, 'run');
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
    mkdirSync(runDir, { recursive: true, mode: 0o700 });

    const context: SandboxContext = {
      sandboxId: input.sandboxId,
      workspaceDir,
      runDir,
      spec: {
        rootfsRef: input.spec.rootfsRef,
        resources: input.spec.resources,
        network: input.spec.network,
        mounts: input.spec.mounts,
        env: input.spec.env,
      },
      llm: {},
    };

    let proxy: LlmProxy | undefined;
    try {
      await this.deps.driver.create(context);
      proxy =
        this.deps.driver.kind === 'bwrap'
          ? await startLlmProxy({
              gatewayUrl: input.llmGatewayUrl,
              sandboxToken: input.sandboxToken,
              mode: 'unix',
              socketPath: join(runDir, 'llm.sock'),
              allowedGatewayOrigins: this.deps.config.allowedGatewayOrigins,
            })
          : await startLlmProxy({
              gatewayUrl: input.llmGatewayUrl,
              sandboxToken: input.sandboxToken,
              mode: 'tcp',
              allowedGatewayOrigins: this.deps.config.allowedGatewayOrigins,
            });
      context.llm = { socketPath: proxy.socketPath, port: proxy.port };

      if (this.closing) {
        await proxy.close().catch(() => undefined);
        await this.deps.driver.stop(context).catch(() => undefined);
        rmSync(sandboxDir, { recursive: true, force: true });
        throw new RunnerError(503, 'RUNNER_CLOSING', '运行器正在关闭');
      }

      const now = Date.now();
      this.records.set(input.sandboxId, {
        input,
        context,
        proxy,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
        running: false,
      });
      this.deps.logger.info(
        { sandboxId: input.sandboxId, driver: this.deps.driver.kind },
        'sandbox created',
      );

      return {
        sandboxId: input.sandboxId,
        workspaceRef: workspaceDir,
        rootfsRef: input.spec.rootfsRef,
        driver: this.deps.driver.kind,
        expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
      };
    } catch (error) {
      await proxy?.close().catch(() => undefined);
      await this.deps.driver.stop(context).catch(() => undefined);
      rmSync(sandboxDir, { recursive: true, force: true });
      if (error instanceof RunnerError) throw error;
      throw new RunnerError(500, 'SANDBOX_CREATE_FAILED', errorMessage(error));
    }
  }

  assertExecutable(sandboxId: string): void {
    const record = this.require(sandboxId);
    if (record.expiresAt <= Date.now()) {
      throw new RunnerError(410, 'SANDBOX_EXPIRED', '沙箱已过期');
    }
    if (record.running) {
      throw new RunnerError(409, 'SANDBOX_BUSY', '沙箱正在执行其他作业');
    }
  }

  async exec(
    sandboxId: string,
    input: ExecInput,
    onEvent: (event: RuntimeEvent) => void,
    externalSignal: AbortSignal,
  ): Promise<ExecResult> {
    const record = this.require(sandboxId);
    if (record.expiresAt <= Date.now()) {
      throw new RunnerError(410, 'SANDBOX_EXPIRED', '沙箱已过期');
    }
    if (record.running) {
      throw new RunnerError(409, 'SANDBOX_BUSY', '沙箱正在执行其他作业');
    }

    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });

    record.running = true;
    record.controller = controller;
    const running = this.deps.driver
      .exec(record.context, input, onEvent, controller.signal)
      .finally(() => {
        externalSignal.removeEventListener('abort', onExternalAbort);
        record.running = false;
        record.controller = undefined;
        record.runningPromise = undefined;
      });
    record.runningPromise = running;

    try {
      return await running;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new RunnerError(499, 'SANDBOX_JOB_CANCELED', '沙箱作业已取消');
      }
      const code = error instanceof RuntimeProcessError ? error.code : 'SANDBOX_JOB_FAILED';
      this.deps.logger.warn(
        { sandboxId, jobId: input.jobId, code, error: errorMessage(error) },
        'sandbox job failed',
      );
      throw new RunnerError(500, code, errorMessage(error));
    }
  }

  async stop(sandboxId: string): Promise<void> {
    const pendingStop = this.stopping.get(sandboxId);
    if (pendingStop) {
      await pendingStop;
      return;
    }
    const record = this.records.get(sandboxId);
    if (!record) {
      throw new RunnerError(404, 'SANDBOX_NOT_FOUND', '沙箱不存在');
    }
    this.records.delete(sandboxId);

    const teardown = (async () => {
      record.controller?.abort();
      if (record.runningPromise) {
        await record.runningPromise.catch(() => undefined);
      }
      await record.proxy.close().catch(() => undefined);
      await this.deps.driver.stop(record.context).catch((error: unknown) => {
        this.deps.logger.warn(
          { sandboxId, error: errorMessage(error) },
          'failed to remove sandbox files',
        );
      });
      rmSync(this.sandboxDir(sandboxId), { recursive: true, force: true });
      this.deps.logger.info({ sandboxId }, 'sandbox stopped');
    })();

    this.stopping.set(sandboxId, teardown);
    try {
      await teardown;
    } finally {
      this.stopping.delete(sandboxId);
    }
  }

  async cleanupExpired(): Promise<number> {
    const expired = [...this.records.entries()]
      .filter(([, record]) => record.expiresAt <= Date.now())
      .map(([id]) => id);
    for (const id of expired) {
      await this.stop(id).catch(() => undefined);
    }
    return expired.length;
  }

  private sandboxDir(sandboxId: string): string {
    return join(this.deps.config.rootDir, 'sandboxes', sandboxId);
  }

  private sweepStaleDirectories(): void {
    for (const subdir of ['sandboxes', 'jobs']) {
      const dir = join(this.deps.config.rootDir, subdir);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        try {
          rmSync(join(dir, entry), { recursive: true, force: true });
        } catch {
          // Best effort sweep of leftover crash directories.
        }
      }
    }
  }

  private require(sandboxId: string): SandboxRecord {
    const record = this.records.get(sandboxId);
    if (!record) {
      throw new RunnerError(404, 'SANDBOX_NOT_FOUND', '沙箱不存在');
    }
    return record;
  }
}

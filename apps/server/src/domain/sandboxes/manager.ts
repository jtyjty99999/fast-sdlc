import {
  SANDBOX_ACTIVE_STATUSES,
  type Sandbox,
  type SandboxHost,
  type SandboxProfile,
  type SandboxStatus,
  type SnapshotSandboxProfile,
} from '@autosdd/shared';
import type { AppConfig } from '../../config';
import type { ModelRuntime } from '../models/repository';
import type { RunRepository } from '../tasks/run-repository';
import type { SandboxRepository } from './repository';
import type { RunnerClient, RunnerTarget } from './runner-client';
import type { SandboxService } from './service';
import { createSandboxToken, toSnapshotSandboxProfile } from './tokens';
import { AppError } from '../../http/errors';
import type {
  AgentExecutor,
  ExecutorEmit,
  ExecutorInput,
  ExecutorResult,
} from '../../execution/types';

const ACTIVE_SANDBOX_STATUSES = new Set<string>(SANDBOX_ACTIVE_STATUSES);
const REAPER_INTERVAL_MS = 60_000;
const RECOVERY_STOP_TIMEOUT_MS = 5_000;

export interface SandboxLogger {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
}

interface SandboxManagerDeps {
  sandboxes: SandboxRepository;
  service: SandboxService;
  runner: RunnerClient;
  runs?: RunRepository | undefined;
  config: AppConfig;
  logger: SandboxLogger;
}

export interface EnsureSandboxInput {
  runId: string;
  taskId: string;
  profile: SnapshotSandboxProfile;
  signal?: AbortSignal | undefined;
}

export interface SandboxStepOptions {
  sandbox: Sandbox;
  runId: string;
  stepRunId: string;
  stepKey: string;
  stepName: string;
  timeoutSeconds: number;
  model: ModelRuntime;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isTimeoutReason(signal: AbortSignal): boolean {
  return signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
}

class SandboxStepExecutor implements AgentExecutor {
  readonly kind = 'sandbox' as const;
  readonly model: string;
  private readonly deps: SandboxManagerDeps;
  private readonly options: SandboxStepOptions;
  private readonly target: RunnerTarget;

  constructor(
    deps: SandboxManagerDeps,
    options: SandboxStepOptions,
    target: RunnerTarget,
  ) {
    this.deps = deps;
    this.options = options;
    this.target = target;
    this.model = options.model.modelId;
  }

  async run(
    input: ExecutorInput,
    emit: ExecutorEmit,
    signal: AbortSignal,
  ): Promise<ExecutorResult> {
    signal.throwIfAborted();
    const { sandboxes, runner } = this.deps;
    const { sandbox, runId, stepRunId, stepKey, stepName, timeoutSeconds } = this.options;

    const job = sandboxes.createJob({
      sandboxId: sandbox.id,
      runId,
      stepRunId,
      stepKey,
      kind: 'AGENT_STEP',
    });
    sandboxes.markJobRunning(job.id);
    this.markSandbox(sandbox.id, 'RUNNING');

    try {
      const done = await runner.exec(
        this.target,
        sandbox.id,
        {
          jobId: job.id,
          stepKey,
          stepName,
          agentName: input.agentName,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          model: {
            modelId: this.options.model.modelId,
            maxTokens: this.options.model.maxTokens,
          },
          timeoutSeconds,
        },
        signal,
        (event) => {
          if (event.type === 'delta') emit({ type: 'delta', text: event.text });
        },
      );

      sandboxes.finishJob(job.id, 'SUCCEEDED', { exitCode: 0 });
      this.markSandboxReady(sandbox.id);
      return {
        outputMd: done.output,
        inputTokens: done.inputTokens,
        outputTokens: done.outputTokens,
        model: done.model,
      };
    } catch (error) {
      if ((isAbortError(error) || signal.aborted) && !isTimeoutReason(signal)) {
        sandboxes.finishJob(job.id, 'CANCELED', { error: '作业已取消' });
      } else {
        const message = isTimeoutReason(signal)
          ? `步骤超时（${timeoutSeconds}s）`
          : errorMessage(error);
        sandboxes.finishJob(job.id, 'FAILED', { error: message });
        this.markSandboxReady(sandbox.id);
      }
      throw error;
    }
  }

  private markSandbox(sandboxId: string, status: SandboxStatus): void {
    const current = this.deps.sandboxes.findSandbox(sandboxId);
    if (!current || !ACTIVE_SANDBOX_STATUSES.has(current.status)) return;
    this.deps.sandboxes.setSandboxStatus(sandboxId, status);
  }

  private markSandboxReady(sandboxId: string): void {
    this.markSandbox(sandboxId, 'READY');
  }
}

export class SandboxManager {
  private reaperTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SandboxManagerDeps) {}

  startReaper(): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      void this.reapExpiredSandboxes();
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref();
  }

  stopReaper(): void {
    if (!this.reaperTimer) return;
    clearInterval(this.reaperTimer);
    this.reaperTimer = undefined;
  }

  async reapExpiredSandboxes(): Promise<number> {
    const expired = this.deps.sandboxes.listExpiredActiveSandboxes();
    if (expired.length === 0) return 0;
    await Promise.allSettled(
      expired.map((sandbox) =>
        this.deps.service.stopSandbox(sandbox.id, { timeoutMs: RECOVERY_STOP_TIMEOUT_MS }),
      ),
    );
    return expired.length;
  }

  getProfileSnapshot(profileId: string): SnapshotSandboxProfile {
    return toSnapshotSandboxProfile(this.requireProfile(profileId));
  }

  getSandboxForRun(runId: string): Sandbox | undefined {
    return this.deps.sandboxes.findSandboxByRun(runId);
  }

  async ensureRunSandbox(input: EnsureSandboxInput): Promise<Sandbox> {
    const { sandboxes, runner, config } = this.deps;
    if (!config.sandboxEnabled) {
      throw new AppError(
        409,
        'SANDBOX_DISABLED',
        '远程沙箱执行未启用，请设置 SANDBOX_ENABLED=true 后重启服务',
      );
    }

    input.signal?.throwIfAborted();

    const existing = sandboxes.findSandboxByRun(input.runId);
    if (existing) {
      if (ACTIVE_SANDBOX_STATUSES.has(existing.status)) return existing;
      throw new AppError(
        409,
        'SANDBOX_NOT_AVAILABLE',
        '该执行的沙箱已停止，无法继续运行，请重新执行任务',
        { sandboxId: existing.id, status: existing.status },
      );
    }

    this.requireProfile(input.profile.id);
    const host = this.pickHost();
    const token = createSandboxToken();
    const tokenExpiresAt = new Date(
      Date.now() + input.profile.ttlSeconds * 1000,
    ).toISOString();

    const sandbox = sandboxes.createSandbox({
      hostId: host.id,
      profileId: input.profile.id,
      taskId: input.taskId,
      runId: input.runId,
      rootfsRef: input.profile.rootfsRef,
      tokenHash: token.hash,
      tokenExpiresAt,
    });

    const target = this.requireHostTarget(host.id);
    try {
      const created = await runner.createSandbox(
        target,
        {
          sandboxId: sandbox.id,
          runId: input.runId,
          taskId: input.taskId,
          spec: {
            rootfsRef: input.profile.rootfsRef,
            resources: input.profile.resources,
            network: input.profile.network,
            tools: input.profile.tools,
            mounts: input.profile.mounts,
            ttlSeconds: input.profile.ttlSeconds,
            env: input.profile.env,
          },
          llmGatewayUrl: `${config.sandboxGatewayUrl}/internal/sandbox/llm`,
          sandboxToken: token.raw,
        },
        input.signal,
      );

      const transitioned =
        !input.signal?.aborted &&
        sandboxes.markSandboxReady(sandbox.id, created.workspaceRef, created.expiresAt);
      if (!transitioned) {
        // The run was canceled while createSandbox was in flight; clean up the runner sandbox.
        await runner.stopSandbox(target, sandbox.id, RECOVERY_STOP_TIMEOUT_MS).catch(() => undefined);
        sandboxes.markSandboxStopped(sandbox.id, null);
        const abortError = new Error('沙箱准备已取消');
        abortError.name = 'AbortError';
        throw abortError;
      }

      sandboxes.recordHostHealth(host.id, {
        status: 'ONLINE',
        driver: created.driver,
      });
      this.deps.logger.info(
        { sandboxId: sandbox.id, hostId: host.id, runId: input.runId },
        'sandbox provisioned',
      );
      return sandboxes.findSandbox(sandbox.id)!;
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        await runner.stopSandbox(target, sandbox.id, RECOVERY_STOP_TIMEOUT_MS).catch(() => undefined);
        const current = sandboxes.findSandbox(sandbox.id);
        if (current && ACTIVE_SANDBOX_STATUSES.has(current.status)) {
          sandboxes.markSandboxStopped(sandbox.id, null);
        }
        throw error;
      }
      // Best-effort compensating stop in case the runner created the sandbox before timing out.
      await runner.stopSandbox(target, sandbox.id, RECOVERY_STOP_TIMEOUT_MS).catch(() => undefined);
      const message = errorMessage(error);
      sandboxes.markSandboxFailed(sandbox.id, message);
      this.deps.logger.error(
        { sandboxId: sandbox.id, hostId: host.id, error: message },
        'sandbox provisioning failed',
      );
      throw error;
    }
  }

  createStepExecutor(options: SandboxStepOptions): AgentExecutor {
    const target = this.requireHostTarget(options.sandbox.hostId);
    return new SandboxStepExecutor(this.deps, options, target);
  }

  markRunSandbox(runId: string, status: SandboxStatus): void {
    const sandbox = this.deps.sandboxes.findSandboxByRun(runId);
    if (!sandbox || !ACTIVE_SANDBOX_STATUSES.has(sandbox.status)) return;
    this.deps.sandboxes.setSandboxStatus(sandbox.id, status);
  }

  async stopRunSandbox(runId: string, reason: string): Promise<boolean> {
    const sandbox = this.deps.sandboxes.findSandboxByRun(runId);
    if (!sandbox || !ACTIVE_SANDBOX_STATUSES.has(sandbox.status)) return true;
    try {
      const result = await this.deps.service.stopSandbox(sandbox.id);
      if (result.status === 'STOPPED') {
        this.deps.logger.info({ sandboxId: sandbox.id, reason }, 'sandbox stopped');
        return true;
      }
      this.deps.logger.warn(
        { sandboxId: sandbox.id, error: result.error },
        'sandbox failed to stop cleanly',
      );
      return false;
    } catch (error) {
      this.deps.logger.warn(
        { sandboxId: sandbox.id, error: errorMessage(error) },
        'failed to stop sandbox',
      );
      return false;
    }
  }

  async recoverActiveSandboxes(): Promise<number> {
    const active = this.deps.sandboxes.listActiveSandboxes();
    const toStop = active.filter((sandbox) => {
      if (sandbox.status === 'WAITING_APPROVAL' && this.deps.runs) {
        const run = this.deps.runs.findRun(sandbox.runId);
        if (run && run.status === 'WAITING_APPROVAL') return false;
      }
      return true;
    });
    if (toStop.length === 0) return 0;

    await Promise.allSettled(
      toStop.map(async (sandbox) => {
        try {
          await this.deps.service.stopSandbox(sandbox.id, {
            timeoutMs: RECOVERY_STOP_TIMEOUT_MS,
          });
        } catch (error) {
          this.deps.logger.warn(
            { sandboxId: sandbox.id, error: errorMessage(error) },
            'failed to stop orphaned sandbox',
          );
        }
      }),
    );
    return toStop.length;
  }

  private pickHost(): SandboxHost {
    const candidates = this.deps.sandboxes
      .listHosts()
      .filter((host) => host.status === 'ONLINE' && host.activeSandboxes < host.capacity)
      .sort(
        (a, b) =>
          a.activeSandboxes - b.activeSandboxes || a.createdAt.localeCompare(b.createdAt),
      );
    const host = candidates[0];
    if (!host) {
      throw new AppError(
        503,
        'SANDBOX_NO_CAPACITY',
        '没有可用的沙箱主机：请先在沙箱管理中注册主机、完成健康检查并确认有空闲容量',
      );
    }
    return host;
  }

  private requireProfile(profileId: string): SandboxProfile {
    const profile = this.deps.sandboxes.findProfile(profileId);
    if (!profile) {
      throw new AppError(409, 'SANDBOX_PROFILE_NOT_FOUND', '工作流绑定的沙箱配置不存在');
    }
    if (profile.status !== 'ACTIVE') {
      throw new AppError(409, 'SANDBOX_PROFILE_DISABLED', '工作流绑定的沙箱配置已停用');
    }
    return profile;
  }

  private requireHostTarget(hostId: string): RunnerTarget {
    const runtime = this.deps.sandboxes.findHostRuntime(hostId);
    if (!runtime) {
      throw new AppError(409, 'SANDBOX_HOST_MISSING', '沙箱主机不存在或已被删除');
    }
    return { endpoint: runtime.host.endpoint, token: runtime.token };
  }
}

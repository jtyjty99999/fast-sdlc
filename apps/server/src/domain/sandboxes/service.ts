import { randomBytes } from 'node:crypto';
import {
  SANDBOX_ACTIVE_STATUSES,
  type Sandbox,
  type SandboxDetail,
  type SandboxHost,
  type SandboxHostCheckResult,
  type SandboxHostCreated,
  type SandboxHostInput,
  type SandboxHostStatus,
  type SandboxOverview,
  type SandboxProfile,
  type SandboxProfileInput,
} from '@autosdd/shared';
import type { RunnerClient, RunnerTarget } from './runner-client';
import type { ProfileWrite, SandboxRepository } from './repository';
import { conflict, notFound } from '../../http/errors';

const DEFAULT_RESOURCES: SandboxProfile['resources'] = {
  cpu: 2,
  memoryMb: 2048,
  pids: 256,
  diskMb: 4096,
  tmpfsMb: 256,
};

const DEFAULT_NETWORK: SandboxProfile['network'] = { mode: 'llm-proxy', allowlist: [] };

const DEFAULT_TOOLS: SandboxProfile['tools'] = {
  exec: { allow: [], deny: [], timeoutSeconds: 120, maxOutputBytes: 1_048_576 },
  fs: { read: ['/workspace'], write: ['/workspace'] },
  maxToolCalls: 200,
};

const DEFAULT_ARTIFACTS: SandboxProfile['artifacts'] = {
  include: [],
  exclude: [],
  maxBytes: 52_428_800,
};

const ACTIVE_SANDBOX_STATUSES = new Set<string>(SANDBOX_ACTIVE_STATUSES);
const HOST_TOKEN_BYTES = 32;

function normalizeProfileInput(input: SandboxProfileInput): ProfileWrite {
  return {
    name: input.name.trim(),
    description: input.description?.trim() ?? '',
    rootfsRef: input.rootfsRef.trim(),
    resources: { ...DEFAULT_RESOURCES, ...(input.resources ?? {}) },
    network: {
      mode: input.network?.mode ?? DEFAULT_NETWORK.mode,
      allowlist: input.network?.allowlist ?? [],
    },
    tools: {
      exec: { ...DEFAULT_TOOLS.exec, ...(input.tools?.exec ?? {}) },
      fs: { ...DEFAULT_TOOLS.fs, ...(input.tools?.fs ?? {}) },
      maxToolCalls: input.tools?.maxToolCalls ?? DEFAULT_TOOLS.maxToolCalls,
    },
    mounts: input.mounts ?? [],
    env: input.env ?? [],
    artifacts: { ...DEFAULT_ARTIFACTS, ...(input.artifacts ?? {}) },
    ttlSeconds: input.ttlSeconds ?? 7200,
    idleTimeoutSeconds: input.idleTimeoutSeconds ?? 600,
    approvalTtlSeconds: input.approvalTtlSeconds ?? 1800,
    status: input.status ?? 'ACTIVE',
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('FOREIGN KEY constraint failed');
}

export class SandboxService {
  constructor(
    private readonly sandboxes: SandboxRepository,
    private readonly runner: RunnerClient,
  ) {}

  // ------------------------------------------------------------- profiles

  listProfiles(query: { q?: string; status?: string }): SandboxProfile[] {
    return this.sandboxes.listProfiles(query);
  }

  getProfile(id: string): SandboxProfile {
    const profile = this.sandboxes.findProfile(id);
    if (!profile) throw notFound('沙箱配置不存在');
    return profile;
  }

  createProfile(input: SandboxProfileInput): SandboxProfile {
    const write = normalizeProfileInput(input);
    this.assertProfileNameAvailable(write.name);
    try {
      return this.sandboxes.createProfile(write);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw conflict('SANDBOX_PROFILE_EXISTS', `沙箱配置名称「${write.name}」已存在`);
      }
      throw error;
    }
  }

  updateProfile(id: string, input: SandboxProfileInput): SandboxProfile {
    const existing = this.getProfile(id);
    const write = normalizeProfileInput(input);
    this.assertProfileNameAvailable(write.name, existing.id);
    try {
      const updated = this.sandboxes.updateProfile(id, write);
      if (!updated) throw notFound('沙箱配置不存在');
      return updated;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw conflict('SANDBOX_PROFILE_EXISTS', `沙箱配置名称「${write.name}」已存在`);
      }
      throw error;
    }
  }

  removeProfile(id: string): void {
    this.getProfile(id);
    const workflowCount = this.sandboxes.countWorkflowsUsingProfile(id);
    if (workflowCount > 0) {
      throw conflict(
        'SANDBOX_PROFILE_IN_USE',
        `该沙箱配置已被 ${workflowCount} 个工作流引用，无法删除`,
        { workflowCount },
      );
    }
    const sandboxCount = this.sandboxes.countSandboxesUsingProfile(id);
    if (sandboxCount > 0) {
      throw conflict(
        'SANDBOX_PROFILE_IN_USE',
        `该沙箱配置已有 ${sandboxCount} 个执行实例，无法删除`,
        { sandboxCount },
      );
    }
    try {
      this.sandboxes.removeProfile(id);
    } catch (error) {
      if (isForeignKeyConstraintError(error)) {
        throw conflict('SANDBOX_PROFILE_IN_USE', '该沙箱配置正在被引用，无法删除');
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- hosts

  listHosts(): SandboxHost[] {
    return this.sandboxes.listHosts();
  }

  getHost(id: string): SandboxHost {
    const host = this.sandboxes.findHost(id);
    if (!host) throw notFound('沙箱主机不存在');
    return host;
  }

  createHost(input: SandboxHostInput): SandboxHostCreated {
    const name = input.name.trim();
    this.assertHostNameAvailable(name);
    const token = input.token?.trim() || randomBytes(HOST_TOKEN_BYTES).toString('hex');
    try {
      const host = this.sandboxes.createHost({
        name,
        endpoint: input.endpoint.trim().replace(/\/+$/, ''),
        token,
        capacity: input.capacity ?? 1,
        labels: input.labels ?? {},
      });
      return { host, token };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw conflict('SANDBOX_HOST_EXISTS', `沙箱主机名称「${name}」已存在`);
      }
      throw error;
    }
  }

  updateHost(id: string, input: SandboxHostInput): SandboxHost {
    const existing = this.getHost(id);
    const name = input.name.trim();
    this.assertHostNameAvailable(name, existing.id);
    try {
      const updated = this.sandboxes.updateHost(id, {
        name,
        endpoint: input.endpoint.trim().replace(/\/+$/, ''),
        ...(input.token?.trim() ? { token: input.token.trim() } : {}),
        capacity: input.capacity ?? existing.capacity,
        labels: input.labels ?? existing.labels,
      });
      if (!updated) throw notFound('沙箱主机不存在');
      return updated;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw conflict('SANDBOX_HOST_EXISTS', `沙箱主机名称「${name}」已存在`);
      }
      throw error;
    }
  }

  removeHost(id: string): void {
    this.getHost(id);
    const sandboxCount = this.sandboxes.countSandboxesForHost(id);
    if (sandboxCount > 0) {
      throw conflict(
        'SANDBOX_HOST_IN_USE',
        `该主机上存在 ${sandboxCount} 个沙箱实例，无法删除`,
        { sandboxCount },
      );
    }
    try {
      this.sandboxes.removeHost(id);
    } catch (error) {
      if (isForeignKeyConstraintError(error)) {
        throw conflict('SANDBOX_HOST_IN_USE', '该主机上存在沙箱实例，无法删除');
      }
      throw error;
    }
  }

  setHostStatus(id: string, status: SandboxHostStatus): SandboxHost {
    this.getHost(id);
    this.sandboxes.setHostStatus(id, status);
    return this.getHost(id);
  }

  async checkHost(id: string): Promise<SandboxHostCheckResult> {
    this.getHost(id);
    const runtime = this.sandboxes.findHostRuntime(id);
    if (!runtime) throw notFound('沙箱主机不存在');

    const startedAt = Date.now();
    try {
      const health = await this.runner.health({
        endpoint: runtime.host.endpoint,
        token: runtime.token,
      });
      this.sandboxes.recordHostHealth(id, {
        status: 'ONLINE',
        version: health.version,
        driver: health.driver,
      });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        version: health.version,
        driver: health.driver,
        capacity: health.capacity,
        activeSandboxes: health.activeSandboxes,
      };
    } catch (error) {
      const current = this.sandboxes.findHost(id);
      if (current && current.status !== 'DRAINING' && current.status !== 'REVOKED') {
        this.sandboxes.recordHostHealth(id, { status: 'OFFLINE' });
      }
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: errorMessage(error),
      };
    }
  }

  hostRuntime(id: string): RunnerTarget | undefined {
    const runtime = this.sandboxes.findHostRuntime(id);
    if (!runtime) return undefined;
    return { endpoint: runtime.host.endpoint, token: runtime.token };
  }

  // ------------------------------------------------------------ sandboxes

  listSandboxes(query: { status?: string; hostId?: string; runId?: string }): Sandbox[] {
    return this.sandboxes.listSandboxes(query);
  }

  getSandbox(id: string): SandboxDetail {
    const detail = this.sandboxes.findSandboxDetail(id);
    if (!detail) throw notFound('沙箱实例不存在');
    return detail;
  }

  overview(): SandboxOverview {
    return this.sandboxes.overview();
  }

  async stopSandbox(id: string, options?: { timeoutMs?: number }): Promise<SandboxDetail> {
    const sandbox = this.getSandbox(id);
    const canRetryStop = sandbox.status === 'FAILED' && Boolean(sandbox.error?.includes('运行器停止失败'));
    if (!ACTIVE_SANDBOX_STATUSES.has(sandbox.status) && !canRetryStop) {
      return sandbox;
    }

    this.sandboxes.setSandboxStatus(id, 'STOPPING');
    // Immediately revoke active jobs so the LLM gateway rejects calls while stopping.
    this.sandboxes.cancelRunningJobs(id, '沙箱已停止');

    let stopError: string | null = null;
    const target = this.hostRuntime(sandbox.hostId);
    if (target) {
      try {
        await this.runner.stopSandbox(target, sandbox.id, options?.timeoutMs);
      } catch (error) {
        stopError = `运行器停止失败：${errorMessage(error)}`;
      }
    } else {
      stopError = '沙箱主机已被删除，无法通知运行器';
    }

    if (stopError) {
      this.sandboxes.markSandboxFailed(id, stopError);
    } else {
      this.sandboxes.markSandboxStopped(id, null);
    }
    return this.getSandbox(id);
  }

  removeSandbox(id: string): void {
    const sandbox = this.getSandbox(id);
    if (ACTIVE_SANDBOX_STATUSES.has(sandbox.status)) {
      throw conflict('SANDBOX_ACTIVE', '请先停止沙箱，再删除记录');
    }
    this.sandboxes.removeSandbox(id);
  }

  private assertProfileNameAvailable(name: string, exceptId?: string): void {
    const existing = this.sandboxes.findProfileByName(name);
    if (existing && existing.id !== exceptId) {
      throw conflict('SANDBOX_PROFILE_EXISTS', `沙箱配置名称「${name}」已存在`);
    }
  }

  private assertHostNameAvailable(name: string, exceptId?: string): void {
    const existing = this.sandboxes.findHostByName(name);
    if (existing && existing.id !== exceptId) {
      throw conflict('SANDBOX_HOST_EXISTS', `沙箱主机名称「${name}」已存在`);
    }
  }
}

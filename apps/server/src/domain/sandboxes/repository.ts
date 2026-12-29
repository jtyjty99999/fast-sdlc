import type {
  Sandbox,
  SandboxDetail,
  SandboxHost,
  SandboxHostStatus,
  SandboxJob,
  SandboxJobStatus,
  SandboxOverview,
  SandboxProfile,
  SandboxProfileStatus,
  SandboxStatus,
} from '@autosdd/shared';
import type { Db } from '../../db/database';
import { nowIso } from '../../db/clock';
import { newId } from '../../db/ids';
import { likePattern } from '../../db/like';

const ACTIVE_SANDBOX_SQL = `('ALLOCATING','PREPARING','READY','RUNNING','WAITING_APPROVAL','STOPPING')`;

interface HostRow {
  id: string;
  name: string;
  endpoint: string;
  token: string;
  status: string;
  labels_json: string;
  capacity: number;
  version: string | null;
  driver: string | null;
  last_heartbeat_at: string | null;
  created_at: string;
  updated_at: string;
  active_sandboxes?: number;
}

interface ProfileRow {
  id: string;
  name: string;
  description: string;
  rootfs_ref: string;
  resources_json: string;
  network_json: string;
  tools_json: string;
  mounts_json: string;
  env_json: string;
  artifacts_json: string;
  ttl_seconds: number;
  idle_timeout_seconds: number;
  approval_ttl_seconds: number;
  status: string;
  created_at: string;
  updated_at: string;
  sandbox_count?: number;
}

interface SandboxRow {
  id: string;
  host_id: string;
  host_name: string;
  profile_id: string;
  profile_name: string;
  task_id: string;
  run_id: string;
  status: string;
  workspace_ref: string | null;
  rootfs_ref: string;
  token_expires_at: string;
  error: string | null;
  created_at: string;
  ready_at: string | null;
  expires_at: string | null;
  stopped_at: string | null;
  job_count?: number;
}

interface JobRow {
  id: string;
  sandbox_id: string;
  run_id: string;
  step_run_id: string | null;
  step_key: string | null;
  kind: string;
  status: string;
  exit_code: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function parseJson<T>(value: string, fallback?: T): T {
  try {
    return JSON.parse(value) as T;
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw error;
  }
}

export interface SandboxAuthRecord {
  id: string;
  runId: string;
  status: SandboxStatus;
  tokenExpiresAt: string;
  expiresAt: string | null;
}

function mapHost(row: HostRow): SandboxHost {
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    status: row.status as SandboxHostStatus,
    labels: parseJson<Record<string, string>>(row.labels_json),
    capacity: row.capacity,
    activeSandboxes: row.active_sandboxes ?? 0,
    version: row.version,
    driver: (row.driver as SandboxHost['driver']) ?? null,
    hasToken: row.token.length > 0,
    lastHeartbeatAt: row.last_heartbeat_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProfile(row: ProfileRow): SandboxProfile {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    rootfsRef: row.rootfs_ref,
    resources: parseJson<SandboxProfile['resources']>(row.resources_json),
    network: parseJson<SandboxProfile['network']>(row.network_json),
    tools: parseJson<SandboxProfile['tools']>(row.tools_json),
    mounts: parseJson<SandboxProfile['mounts']>(row.mounts_json),
    env: parseJson<string[]>(row.env_json),
    artifacts: parseJson<SandboxProfile['artifacts']>(row.artifacts_json),
    ttlSeconds: row.ttl_seconds,
    idleTimeoutSeconds: row.idle_timeout_seconds,
    approvalTtlSeconds: row.approval_ttl_seconds,
    status: row.status as SandboxProfileStatus,
    sandboxCount: row.sandbox_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSandbox(row: SandboxRow): Sandbox {
  return {
    id: row.id,
    hostId: row.host_id,
    hostName: row.host_name,
    profileId: row.profile_id,
    profileName: row.profile_name,
    taskId: row.task_id,
    runId: row.run_id,
    status: row.status as SandboxStatus,
    workspaceRef: row.workspace_ref,
    rootfsRef: row.rootfs_ref,
    error: row.error,
    jobCount: row.job_count ?? 0,
    createdAt: row.created_at,
    readyAt: row.ready_at,
    expiresAt: row.expires_at,
    stoppedAt: row.stopped_at,
  };
}

function mapJob(row: JobRow): SandboxJob {
  return {
    id: row.id,
    sandboxId: row.sandbox_id,
    runId: row.run_id,
    stepRunId: row.step_run_id,
    stepKey: row.step_key,
    kind: row.kind,
    status: row.status as SandboxJobStatus,
    exitCode: row.exit_code,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export interface HostWrite {
  name: string;
  endpoint: string;
  token: string;
  capacity: number;
  labels: Record<string, string>;
}

export interface ProfileWrite {
  name: string;
  description: string;
  rootfsRef: string;
  resources: SandboxProfile['resources'];
  network: SandboxProfile['network'];
  tools: SandboxProfile['tools'];
  mounts: SandboxProfile['mounts'];
  env: string[];
  artifacts: SandboxProfile['artifacts'];
  ttlSeconds: number;
  idleTimeoutSeconds: number;
  approvalTtlSeconds: number;
  status: SandboxProfileStatus;
}

export class SandboxRepository {
  constructor(private readonly db: Db) {}

  // ---------------------------------------------------------------- hosts

  listHosts(): SandboxHost[] {
    const rows = this.db
      .prepare(
        `SELECT h.*,
           (SELECT COUNT(*) FROM sandboxes s
             WHERE s.host_id = h.id AND s.status IN ${ACTIVE_SANDBOX_SQL}) AS active_sandboxes
         FROM sandbox_hosts h
         ORDER BY h.created_at ASC`,
      )
      .all() as HostRow[];
    return rows.map(mapHost);
  }

  findHost(id: string): SandboxHost | undefined {
    const row = this.db
      .prepare(
        `SELECT h.*,
           (SELECT COUNT(*) FROM sandboxes s
             WHERE s.host_id = h.id AND s.status IN ${ACTIVE_SANDBOX_SQL}) AS active_sandboxes
         FROM sandbox_hosts h WHERE h.id = ?`,
      )
      .get(id) as HostRow | undefined;
    return row ? mapHost(row) : undefined;
  }

  findHostRuntime(id: string): { host: SandboxHost; token: string } | undefined {
    const row = this.db.prepare('SELECT * FROM sandbox_hosts WHERE id = ?').get(id) as
      | HostRow
      | undefined;
    if (!row) return undefined;
    return { host: mapHost(row), token: row.token };
  }

  findHostByName(name: string): SandboxHost | undefined {
    const row = this.db.prepare('SELECT * FROM sandbox_hosts WHERE name = ?').get(name) as
      | HostRow
      | undefined;
    return row ? mapHost(row) : undefined;
  }

  createHost(input: HostWrite): SandboxHost {
    const now = nowIso();
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO sandbox_hosts
           (id, name, endpoint, token, status, labels_json, capacity, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'OFFLINE', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.endpoint,
        input.token,
        JSON.stringify(input.labels),
        input.capacity,
        now,
        now,
      );
    return this.findHost(id)!;
  }

  updateHost(
    id: string,
    input: { name: string; endpoint: string; token?: string; capacity: number; labels: Record<string, string> },
  ): SandboxHost | undefined {
    const existing = this.db.prepare('SELECT token FROM sandbox_hosts WHERE id = ?').get(id) as
      | { token: string }
      | undefined;
    if (!existing) return undefined;
    this.db
      .prepare(
        `UPDATE sandbox_hosts
         SET name = ?, endpoint = ?, token = ?, capacity = ?, labels_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.endpoint,
        input.token ?? existing.token,
        input.capacity,
        JSON.stringify(input.labels),
        nowIso(),
        id,
      );
    return this.findHost(id);
  }

  setHostStatus(id: string, status: SandboxHostStatus): void {
    this.db
      .prepare('UPDATE sandbox_hosts SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, nowIso(), id);
  }

  recordHostHealth(
    id: string,
    health: {
      status: SandboxHostStatus;
      version?: string;
      driver?: string;
      labels?: Record<string, string>;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE sandbox_hosts
         SET status = CASE WHEN status IN ('DRAINING', 'REVOKED') THEN status ELSE ? END,
             version = COALESCE(?, version),
             driver = COALESCE(?, driver),
             labels_json = COALESCE(?, labels_json),
             last_heartbeat_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        health.status,
        health.version ?? null,
        health.driver ?? null,
        health.labels ? JSON.stringify(health.labels) : null,
        nowIso(),
        nowIso(),
        id,
      );
  }

  removeHost(id: string): boolean {
    return this.db.prepare('DELETE FROM sandbox_hosts WHERE id = ?').run(id).changes > 0;
  }

  countSandboxesForHost(hostId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM sandboxes WHERE host_id = ?')
      .get(hostId) as { c: number };
    return row.c;
  }

  // ------------------------------------------------------------- profiles

  listProfiles(filters: { q?: string; status?: string } = {}): SandboxProfile[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.q) {
      where.push("(p.name LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\')");
      const like = likePattern(filters.q);
      params.push(like, like);
    }
    if (filters.status) {
      where.push('p.status = ?');
      params.push(filters.status);
    }
    const rows = this.db
      .prepare(
        `SELECT p.*,
           (SELECT COUNT(*) FROM sandboxes s WHERE s.profile_id = p.id) AS sandbox_count
         FROM sandbox_profiles p
         ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY p.created_at ASC`,
      )
      .all(...params) as ProfileRow[];
    return rows.map(mapProfile);
  }

  findProfile(id: string): SandboxProfile | undefined {
    const row = this.db
      .prepare(
        `SELECT p.*,
           (SELECT COUNT(*) FROM sandboxes s WHERE s.profile_id = p.id) AS sandbox_count
         FROM sandbox_profiles p WHERE p.id = ?`,
      )
      .get(id) as ProfileRow | undefined;
    return row ? mapProfile(row) : undefined;
  }

  findProfileByName(name: string): SandboxProfile | undefined {
    const row = this.db.prepare('SELECT * FROM sandbox_profiles WHERE name = ?').get(name) as
      | ProfileRow
      | undefined;
    return row ? mapProfile(row) : undefined;
  }

  createProfile(input: ProfileWrite): SandboxProfile {
    const now = nowIso();
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO sandbox_profiles
           (id, name, description, rootfs_ref, resources_json, network_json, tools_json,
            mounts_json, env_json, artifacts_json, ttl_seconds, idle_timeout_seconds,
            approval_ttl_seconds, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.description,
        input.rootfsRef,
        JSON.stringify(input.resources),
        JSON.stringify(input.network),
        JSON.stringify(input.tools),
        JSON.stringify(input.mounts),
        JSON.stringify(input.env),
        JSON.stringify(input.artifacts),
        input.ttlSeconds,
        input.idleTimeoutSeconds,
        input.approvalTtlSeconds,
        input.status,
        now,
        now,
      );
    return this.findProfile(id)!;
  }

  updateProfile(id: string, input: ProfileWrite): SandboxProfile | undefined {
    const exists = this.db.prepare('SELECT id FROM sandbox_profiles WHERE id = ?').get(id);
    if (!exists) return undefined;
    this.db
      .prepare(
        `UPDATE sandbox_profiles
         SET name = ?, description = ?, rootfs_ref = ?, resources_json = ?, network_json = ?,
             tools_json = ?, mounts_json = ?, env_json = ?, artifacts_json = ?,
             ttl_seconds = ?, idle_timeout_seconds = ?, approval_ttl_seconds = ?,
             status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.description,
        input.rootfsRef,
        JSON.stringify(input.resources),
        JSON.stringify(input.network),
        JSON.stringify(input.tools),
        JSON.stringify(input.mounts),
        JSON.stringify(input.env),
        JSON.stringify(input.artifacts),
        input.ttlSeconds,
        input.idleTimeoutSeconds,
        input.approvalTtlSeconds,
        input.status,
        nowIso(),
        id,
      );
    return this.findProfile(id);
  }

  removeProfile(id: string): boolean {
    return this.db.prepare('DELETE FROM sandbox_profiles WHERE id = ?').run(id).changes > 0;
  }

  countWorkflowsUsingProfile(id: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM workflows WHERE sandbox_profile_id = ?')
      .get(id) as { c: number };
    return row.c;
  }

  countSandboxesUsingProfile(id: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM sandboxes WHERE profile_id = ?')
      .get(id) as { c: number };
    return row.c;
  }

  countProfiles(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM sandbox_profiles').get() as { c: number }).c;
  }

  // ------------------------------------------------------------ sandboxes

  createSandbox(input: {
    hostId: string;
    profileId: string;
    taskId: string;
    runId: string;
    rootfsRef: string;
    tokenHash: string;
    tokenExpiresAt: string;
    status?: SandboxStatus;
  }): Sandbox {
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO sandboxes
           (id, host_id, profile_id, task_id, run_id, status, rootfs_ref, token_hash,
            token_expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.hostId,
        input.profileId,
        input.taskId,
        input.runId,
        input.status ?? 'ALLOCATING',
        input.rootfsRef,
        input.tokenHash,
        input.tokenExpiresAt,
        nowIso(),
      );
    return this.findSandbox(id)!;
  }

  findSandbox(id: string): Sandbox | undefined {
    const row = this.db
      .prepare(`${this.sandboxSelect()} WHERE s.id = ?`)
      .get(id) as SandboxRow | undefined;
    return row ? mapSandbox(row) : undefined;
  }

  findSandboxByRun(runId: string): Sandbox | undefined {
    const row = this.db
      .prepare(`${this.sandboxSelect()} WHERE s.run_id = ?`)
      .get(runId) as SandboxRow | undefined;
    return row ? mapSandbox(row) : undefined;
  }

  /**
   * Lightweight server-only lookup used by the LLM gateway (uses idx_sandboxes_token_hash).
   */
  findSandboxAuthByTokenHash(tokenHash: string): SandboxAuthRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, run_id, status, token_expires_at, expires_at
         FROM sandboxes WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          id: string;
          run_id: string;
          status: string;
          token_expires_at: string;
          expires_at: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      runId: row.run_id,
      status: row.status as SandboxStatus,
      tokenExpiresAt: row.token_expires_at,
      expiresAt: row.expires_at,
    };
  }

  findSandboxDetail(id: string): SandboxDetail | undefined {
    const sandbox = this.findSandbox(id);
    if (!sandbox) return undefined;
    return { ...sandbox, jobs: this.listJobs(id) };
  }

  listSandboxes(
    filters: { status?: string; hostId?: string; runId?: string; limit?: number } = {},
  ): Sandbox[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.status) {
      where.push('s.status = ?');
      params.push(filters.status);
    }
    if (filters.hostId) {
      where.push('s.host_id = ?');
      params.push(filters.hostId);
    }
    if (filters.runId) {
      where.push('s.run_id = ?');
      params.push(filters.runId);
    }
    const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 200)));
    const rows = this.db
      .prepare(
        `${this.sandboxSelect()}
         ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY s.created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as SandboxRow[];
    return rows.map(mapSandbox);
  }

  listActiveSandboxes(): Sandbox[] {
    const rows = this.db
      .prepare(
        `${this.sandboxSelect()} WHERE s.status IN ${ACTIVE_SANDBOX_SQL}
         ORDER BY s.created_at ASC`,
      )
      .all() as SandboxRow[];
    return rows.map(mapSandbox);
  }

  listExpiredActiveSandboxes(now = nowIso()): Sandbox[] {
    const rows = this.db
      .prepare(
        `${this.sandboxSelect()}
         WHERE s.status IN ${ACTIVE_SANDBOX_SQL}
           AND ((s.expires_at IS NOT NULL AND s.expires_at <= ?) OR s.token_expires_at <= ?)
         ORDER BY s.created_at ASC`,
      )
      .all(now, now) as SandboxRow[];
    return rows.map(mapSandbox);
  }

  markSandboxReady(id: string, workspaceRef: string, expiresAt: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE sandboxes
         SET status = 'READY', workspace_ref = ?, ready_at = ?, expires_at = ?
         WHERE id = ? AND status = 'ALLOCATING'`,
      )
      .run(workspaceRef, nowIso(), expiresAt, id);
    return result.changes > 0;
  }

  setSandboxStatus(id: string, status: SandboxStatus, error: string | null = null): void {
    this.db
      .prepare('UPDATE sandboxes SET status = ?, error = ? WHERE id = ?')
      .run(status, error, id);
  }

  markSandboxStopped(id: string, error: string | null = null): void {
    this.db
      .prepare("UPDATE sandboxes SET status = 'STOPPED', error = ?, stopped_at = ? WHERE id = ?")
      .run(error, nowIso(), id);
  }

  markSandboxFailed(id: string, error: string): void {
    this.db
      .prepare("UPDATE sandboxes SET status = 'FAILED', error = ?, stopped_at = ? WHERE id = ?")
      .run(error, nowIso(), id);
  }

  removeSandbox(id: string): boolean {
    return this.db.prepare('DELETE FROM sandboxes WHERE id = ?').run(id).changes > 0;
  }

  // ----------------------------------------------------------------- jobs

  createJob(input: {
    sandboxId: string;
    runId: string;
    stepRunId?: string | null;
    stepKey?: string | null;
    kind?: string;
  }): SandboxJob {
    const id = newId();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sandbox_jobs
           (id, sandbox_id, run_id, step_run_id, step_key, kind, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)`,
      )
      .run(
        id,
        input.sandboxId,
        input.runId,
        input.stepRunId ?? null,
        input.stepKey ?? null,
        input.kind ?? 'AGENT_STEP',
        now,
      );
    return this.findJob(id)!;
  }

  findJob(id: string): SandboxJob | undefined {
    const row = this.db.prepare('SELECT * FROM sandbox_jobs WHERE id = ?').get(id) as
      | JobRow
      | undefined;
    return row ? mapJob(row) : undefined;
  }

  listJobs(sandboxId: string): SandboxJob[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_jobs WHERE sandbox_id = ? ORDER BY created_at ASC')
      .all(sandboxId) as JobRow[];
    return rows.map(mapJob);
  }

  markJobRunning(id: string): void {
    this.db
      .prepare("UPDATE sandbox_jobs SET status = 'RUNNING', started_at = ? WHERE id = ?")
      .run(nowIso(), id);
  }

  finishJob(
    id: string,
    status: 'SUCCEEDED' | 'FAILED' | 'CANCELED',
    options: { exitCode?: number | null; error?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE sandbox_jobs
         SET status = ?, exit_code = ?, error = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, options.exitCode ?? null, options.error ?? null, nowIso(), id);
  }

  cancelRunningJobs(sandboxId: string, error = '沙箱已停止'): void {
    this.db
      .prepare(
        `UPDATE sandbox_jobs
         SET status = 'CANCELED', error = ?, finished_at = ?
         WHERE sandbox_id = ? AND status IN ('QUEUED', 'RUNNING')`,
      )
      .run(error, nowIso(), sandboxId);
  }

  // ------------------------------------------------------------- overview

  overview(): SandboxOverview {
    const hosts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'ONLINE' THEN 1 ELSE 0 END) AS online
         FROM sandbox_hosts`,
      )
      .get() as { total: number; online: number | null };
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ${ACTIVE_SANDBOX_SQL} THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed
         FROM sandboxes`,
      )
      .get() as { active: number | null; failed: number | null };

    return {
      counts: {
        hostsTotal: hosts.total,
        hostsOnline: hosts.online ?? 0,
        profiles: this.countProfiles(),
        activeSandboxes: counts.active ?? 0,
        failedSandboxes: counts.failed ?? 0,
      },
      recentSandboxes: this.listSandboxes({ limit: 8 }),
    };
  }

  private sandboxSelect(): string {
    return `SELECT s.*, h.name AS host_name, p.name AS profile_name,
              (SELECT COUNT(*) FROM sandbox_jobs j WHERE j.sandbox_id = s.id) AS job_count
            FROM sandboxes s
            JOIN sandbox_hosts h ON h.id = s.host_id
            JOIN sandbox_profiles p ON p.id = s.profile_id`;
  }
}

export { mapProfile };

-- Remote sandbox execution: hosts, profiles, run-level sandboxes and step jobs.

CREATE TABLE IF NOT EXISTS sandbox_hosts (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  endpoint          TEXT NOT NULL,
  token             TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'OFFLINE'
                    CHECK (status IN ('ONLINE', 'OFFLINE', 'DRAINING', 'REVOKED')),
  labels_json       TEXT NOT NULL DEFAULT '{}',
  capacity          INTEGER NOT NULL DEFAULT 1,
  version           TEXT,
  driver            TEXT CHECK (driver IN ('bwrap', 'mock')),
  last_heartbeat_at TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandbox_profiles (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL UNIQUE,
  description            TEXT NOT NULL DEFAULT '',
  rootfs_ref             TEXT NOT NULL,
  resources_json         TEXT NOT NULL,
  network_json           TEXT NOT NULL,
  tools_json             TEXT NOT NULL,
  mounts_json            TEXT NOT NULL DEFAULT '[]',
  env_json               TEXT NOT NULL DEFAULT '[]',
  artifacts_json         TEXT NOT NULL,
  ttl_seconds            INTEGER NOT NULL DEFAULT 7200,
  idle_timeout_seconds   INTEGER NOT NULL DEFAULT 600,
  approval_ttl_seconds   INTEGER NOT NULL DEFAULT 1800,
  status                 TEXT NOT NULL DEFAULT 'ACTIVE'
                         CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandboxes (
  id               TEXT PRIMARY KEY,
  host_id          TEXT NOT NULL REFERENCES sandbox_hosts(id) ON DELETE RESTRICT,
  profile_id       TEXT NOT NULL REFERENCES sandbox_profiles(id) ON DELETE RESTRICT,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id           TEXT NOT NULL UNIQUE REFERENCES task_runs(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'ALLOCATING'
                   CHECK (status IN ('ALLOCATING', 'PREPARING', 'READY', 'RUNNING',
                                     'WAITING_APPROVAL', 'STOPPING', 'STOPPED', 'FAILED')),
  workspace_ref    TEXT,
  rootfs_ref       TEXT NOT NULL,
  token_hash       TEXT NOT NULL,
  token_expires_at TEXT NOT NULL,
  error            TEXT,
  created_at       TEXT NOT NULL,
  ready_at         TEXT,
  expires_at       TEXT,
  stopped_at       TEXT
);

CREATE TABLE IF NOT EXISTS sandbox_jobs (
  id           TEXT PRIMARY KEY,
  sandbox_id   TEXT NOT NULL REFERENCES sandboxes(id) ON DELETE CASCADE,
  run_id       TEXT NOT NULL,
  step_run_id  TEXT REFERENCES step_runs(id) ON DELETE SET NULL,
  step_key     TEXT,
  kind         TEXT NOT NULL DEFAULT 'AGENT_STEP',
  status       TEXT NOT NULL DEFAULT 'QUEUED'
               CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED')),
  exit_code    INTEGER,
  error        TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
);

ALTER TABLE workflows ADD COLUMN sandbox_profile_id TEXT REFERENCES sandbox_profiles(id);

CREATE INDEX IF NOT EXISTS idx_sandboxes_run ON sandboxes (run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandboxes_token_hash ON sandboxes (token_hash);
CREATE INDEX IF NOT EXISTS idx_sandboxes_status ON sandboxes (status);
CREATE INDEX IF NOT EXISTS idx_sandboxes_host ON sandboxes (host_id, status);
CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_sandbox ON sandbox_jobs (sandbox_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sandbox_jobs_run ON sandbox_jobs (run_id);

INSERT INTO sandbox_profiles
  (id, name, description, rootfs_ref, resources_json, network_json, tools_json,
   mounts_json, env_json, artifacts_json, ttl_seconds, idle_timeout_seconds,
   approval_ttl_seconds, status, created_at, updated_at)
VALUES (
  'sbp_default_node22',
  'Node 22 沙箱',
  '通用 Node 22 执行环境；rootfs 由 runner 主机预先准备。',
  '/var/lib/autosdd/rootfs/node22',
  '{"cpu":2,"memoryMb":2048,"pids":256,"diskMb":4096,"tmpfsMb":256}',
  '{"mode":"llm-proxy","allowlist":[]}',
  '{"exec":{"allow":["node","npm","npx","git","rg","ls","cat","sed","diff"],"deny":["docker","kubectl","ssh","curl","wget"],"timeoutSeconds":120,"maxOutputBytes":1048576},"fs":{"read":["/workspace"],"write":["/workspace"]},"maxToolCalls":200}',
  '[]',
  '["NODE_ENV=test","CI=1"]',
  '{"include":["**/*.md","**/*.json","changes.patch"],"exclude":["node_modules/**",".git/**"],"maxBytes":52428800}',
  7200,
  600,
  1800,
  'ACTIVE',
  '2026-10-31T00:00:00.000Z',
  '2026-10-31T00:00:00.000Z'
);

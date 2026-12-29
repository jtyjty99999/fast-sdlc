import { createHash, randomBytes } from 'node:crypto';
import type { SandboxProfile, SnapshotSandboxProfile } from '@autosdd/shared';

const SANDBOX_TOKEN_BYTES = 32;

export function createSandboxToken(): { raw: string; hash: string } {
  const raw = randomBytes(SANDBOX_TOKEN_BYTES).toString('hex');
  return { raw, hash: hashSandboxToken(raw) };
}

export function hashSandboxToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function toSnapshotSandboxProfile(
  profile: SandboxProfile,
): SnapshotSandboxProfile {
  return {
    id: profile.id,
    name: profile.name,
    rootfsRef: profile.rootfsRef,
    resources: profile.resources,
    network: profile.network,
    tools: profile.tools,
    mounts: profile.mounts,
    env: profile.env,
    artifacts: profile.artifacts,
    ttlSeconds: profile.ttlSeconds,
    idleTimeoutSeconds: profile.idleTimeoutSeconds,
    approvalTtlSeconds: profile.approvalTtlSeconds,
  };
}

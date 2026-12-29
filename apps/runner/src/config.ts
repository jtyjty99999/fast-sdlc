import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type RunnerDriver = 'bwrap' | 'mock';

export interface RunnerConfig {
  host: string;
  port: number;
  token: string;
  driver: RunnerDriver;
  rootDir: string;
  bwrapPath: string;
  runtimePath: string;
  sandboxNode: string;
  rootfsRoot: string | undefined;
  allowedMountRoots: string[];
  allowedGatewayOrigins: string[];
  capacity: number;
  maxSandboxTtlSeconds: number;
  cleanupIntervalMs: number;
  version: string;
}

const DEFAULT_ROOT = resolve(process.cwd(), 'data/runner');
const DEFAULT_RUNTIME = fileURLToPath(new URL('../runtime/agent-runtime.mjs', import.meta.url));
const DEFAULT_CAPACITY = 4;
const DEFAULT_MAX_TTL_SECONDS = 86_400;
const DEFAULT_CLEANUP_INTERVAL_MS = 30_000;
const MIN_TOKEN_LENGTH = 16;

function intFromEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function listFromEnv(value: string | undefined): string[] {
  const trimmed = value?.trim();
  if (!trimmed) return [];
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const token = env.RUNNER_TOKEN?.trim() ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `RUNNER_TOKEN 必须至少 ${MIN_TOKEN_LENGTH} 个字符；控制平面与运行器使用同一令牌`,
    );
  }

  const driver = env.RUNNER_DRIVER?.trim() || 'mock';
  if (driver !== 'bwrap' && driver !== 'mock') {
    throw new Error('RUNNER_DRIVER 必须是 bwrap 或 mock');
  }

  // Resolve operator-supplied paths against the runner's cwd up front: they are
  // later handed to child processes whose cwd is the sandbox workspace.
  const runtimePath = resolve(env.RUNNER_RUNTIME_PATH?.trim() || DEFAULT_RUNTIME);
  if (!existsSync(runtimePath)) {
    throw new Error(`找不到沙箱运行时脚本：${runtimePath}`);
  }

  const bwrapPath = env.RUNNER_BWRAP_PATH?.trim() || '/usr/bin/bwrap';
  if (driver === 'bwrap' && !existsSync(bwrapPath)) {
    throw new Error(
      `RUNNER_DRIVER=bwrap 但找不到 ${bwrapPath}；请安装 bubblewrap，或显式设置 RUNNER_DRIVER=mock 用于开发`,
    );
  }

  const rootfsRootRaw = env.RUNNER_ROOTFS_ROOT?.trim();
  const rootfsRoot = rootfsRootRaw ? resolve(rootfsRootRaw) : undefined;
  if (rootfsRoot === '/') {
    throw new Error('RUNNER_ROOTFS_ROOT 不能设为根目录 /');
  }

  const allowedMountRoots = listFromEnv(env.RUNNER_ALLOWED_MOUNT_ROOTS).map((item) =>
    resolve(item),
  );
  if (allowedMountRoots.includes('/')) {
    throw new Error('RUNNER_ALLOWED_MOUNT_ROOTS 不能包含根目录 /');
  }

  const allowedGatewayOrigins = listFromEnv(env.RUNNER_ALLOWED_GATEWAY_ORIGINS).map((item) => {
    const parsed = new URL(item);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`RUNNER_ALLOWED_GATEWAY_ORIGINS 包含非 http(s) 地址：${item}`);
    }
    return parsed.origin;
  });

  return {
    host: env.RUNNER_HOST?.trim() || '127.0.0.1',
    port: intFromEnv(env.RUNNER_PORT, 4300, 1, 65_535),
    token,
    driver,
    rootDir: resolve(env.RUNNER_ROOT?.trim() || DEFAULT_ROOT),
    bwrapPath,
    runtimePath,
    sandboxNode: env.RUNNER_SANDBOX_NODE?.trim() || 'node',
    rootfsRoot,
    allowedMountRoots,
    allowedGatewayOrigins,
    capacity: intFromEnv(env.RUNNER_CAPACITY, DEFAULT_CAPACITY, 1, 1000),
    maxSandboxTtlSeconds: intFromEnv(
      env.RUNNER_MAX_TTL_SECONDS,
      DEFAULT_MAX_TTL_SECONDS,
      60,
      604_800,
    ),
    cleanupIntervalMs: intFromEnv(
      env.RUNNER_CLEANUP_INTERVAL_MS,
      DEFAULT_CLEANUP_INTERVAL_MS,
      1000,
      3_600_000,
    ),
    version: env.RUNNER_VERSION?.trim() || '1.0.0',
  };
}

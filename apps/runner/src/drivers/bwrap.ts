import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, posix, resolve } from 'node:path';
import type { ExecInput, ExecResult } from '../protocol';
import { runAgentProcess, type RuntimeEvent, type SandboxContext, type SandboxDriver } from './types';

const RESERVED_ENV = new Set([
  'PATH',
  'HOME',
  'JOB_PATH',
  'LLM_SOCKET',
  'LLM_HOST',
  'LLM_PORT',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'NODE_ICU_DATA',
  'NODE_REDIRECT_WARNINGS',
  'NODE_V8_COVERAGE',
  'UV_THREADPOOL_SIZE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'BASH_ENV',
  'ENV',
  'PYTHONPATH',
]);

const RESERVED_ENV_PREFIXES = ['LD_', 'DYLD_'];

const RESERVED_MOUNT_PREFIXES = [
  '/proc',
  '/dev',
  '/tmp',
  '/run',
  '/workspace',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc',
  '/sys',
  '/boot',
  '/root',
];

const FORBIDDEN_ROOTFS_DIRS = new Set([
  '/',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/dev',
  '/sys',
  '/root',
  '/home',
  '/var',
  '/tmp',
  '/run',
]);

const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOSTNAME_PREFIX = 'autosdd-';
const BYTES_PER_MB = 1024 * 1024;

export interface BwrapDriverOptions {
  bwrapPath: string;
  runtimePath: string;
  sandboxNode: string;
  rootfsRoot?: string;
  allowedMountRoots?: string[];
}

export interface BwrapPaths {
  rootfsDir: string;
  workspaceDir: string;
  runDir: string;
  sandboxId: string;
}

export interface BwrapSecurityPolicy {
  rootfsRoot?: string;
  allowedMountRoots?: readonly string[];
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const normalizedRoot = rootRealPath.replace(/\/+$/, '') || '/';
  if (normalizedRoot === '/') return false;
  return (
    candidateRealPath === normalizedRoot ||
    candidateRealPath.startsWith(`${normalizedRoot}/`)
  );
}

export function validateRootfsDir(rootfsRef: string, rootfsRoot?: string): string {
  const trimmed = rootfsRef.trim();
  if (!trimmed || !trimmed.startsWith('/')) {
    throw new Error(`rootfs 必须是绝对路径：${rootfsRef}`);
  }
  if (!existsSync(trimmed) || !statSync(trimmed).isDirectory()) {
    throw new Error(`rootfs 不存在或不是目录：${rootfsRef}`);
  }
  const realRootfs = realpathSync(trimmed);
  if (FORBIDDEN_ROOTFS_DIRS.has(realRootfs)) {
    throw new Error(`不允许使用宿主机受保护目录作为 rootfs：${realRootfs}`);
  }
  if (rootfsRoot) {
    if (!existsSync(rootfsRoot)) {
      throw new Error(`RUNNER_ROOTFS_ROOT 不存在：${rootfsRoot}`);
    }
    const realAllowedRoot = realpathSync(rootfsRoot);
    if (!isWithinRoot(realRootfs, realAllowedRoot) || realRootfs === realAllowedRoot) {
      throw new Error(`rootfs 必须位于 RUNNER_ROOTFS_ROOT（${realAllowedRoot}）子目录下`);
    }
  }
  return realRootfs;
}

function canonicalizeMountTarget(rawTarget: string): string {
  if (!rawTarget.startsWith('/') || rawTarget.includes('\0') || rawTarget.includes('\\')) {
    throw new Error(`挂载目标必须是合法的绝对路径：${rawTarget}`);
  }
  const stripped = rawTarget.replace(/\/+$/, '') || '/';
  const normalized = posix.normalize(stripped);
  if (normalized !== stripped || normalized === '/') {
    throw new Error(`挂载目标必须是规范化的非根绝对路径：${rawTarget}`);
  }
  return normalized;
}

function profileEnv(entries: readonly string[]): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (const entry of entries) {
    const index = entry.indexOf('=');
    if (index <= 0) {
      throw new Error(`环境变量格式不合法：${entry}`);
    }
    const key = entry.slice(0, index).trim();
    const value = entry.slice(index + 1);
    if (!ENV_KEY.test(key)) throw new Error(`环境变量名不合法：${key}`);
    if (
      RESERVED_ENV.has(key) ||
      RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      throw new Error(`不允许覆盖受保护的环境变量：${key}`);
    }
    if (value.includes('\0')) throw new Error(`环境变量 ${key} 包含非法字符`);
    result.push([key, value]);
  }
  return result;
}

function mountArgs(
  context: SandboxContext,
  realRootfsDir: string,
  allowedMountRoots: readonly string[],
): string[] {
  const args: string[] = [];
  if (context.spec.mounts.length === 0) return args;

  const realAllowedRoots = allowedMountRoots
    .filter((root) => existsSync(root))
    .map((root) => realpathSync(root));

  for (const mount of context.spec.mounts) {
    if (realAllowedRoots.length === 0) {
      throw new Error('当前运行器未配置 RUNNER_ALLOWED_MOUNT_ROOTS，禁止自定义宿主机挂载');
    }
    const target = canonicalizeMountTarget(mount.target);
    if (
      RESERVED_MOUNT_PREFIXES.some(
        (prefix) => target === prefix || target.startsWith(`${prefix}/`),
      )
    ) {
      throw new Error(`不允许挂载到受保护路径：${target}`);
    }
    const resolvedSource = resolve(mount.source);
    if (!existsSync(resolvedSource)) {
      throw new Error(`挂载源不存在：${mount.source}`);
    }
    const realSource = realpathSync(resolvedSource);
    if (!realAllowedRoots.some((root) => isWithinRoot(realSource, root))) {
      throw new Error(`挂载源不在允许的宿主机目录白名单内：${mount.source}`);
    }
    const targetOnRootfs = join(realRootfsDir, target);
    if (!existsSync(targetOnRootfs)) {
      throw new Error(`挂载目标在 rootfs 中不存在：${target}`);
    }
    const realTargetOnRootfs = realpathSync(targetOnRootfs);
    if (!isWithinRoot(realTargetOnRootfs, realRootfsDir)) {
      throw new Error(`挂载目标符号链接越界：${target}`);
    }
    args.push(mount.mode === 'rw' ? '--bind' : '--ro-bind', realSource, target);
  }
  return args;
}

export function buildBwrapArgs(
  context: SandboxContext,
  paths: BwrapPaths,
  node: string,
  policy: BwrapSecurityPolicy = {},
): string[] {
  if (context.spec.network.mode !== 'llm-proxy') {
    throw new Error('当前版本只支持 llm-proxy 网络模式');
  }
  if (!context.llm.socketPath) {
    throw new Error('bwrap 沙箱缺少 LLM 代理套接字');
  }
  const realRootfsDir = validateRootfsDir(paths.rootfsDir, policy.rootfsRoot);
  const env = profileEnv(context.spec.env);
  const mounts = mountArgs(context, realRootfsDir, policy.allowedMountRoots ?? []);
  const hostname = `${HOSTNAME_PREFIX}${paths.sandboxId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 16)}`;
  const tmpfsBytes = Math.max(16, context.spec.resources.tmpfsMb) * BYTES_PER_MB;

  return [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--hostname',
    hostname,
    '--ro-bind',
    realRootfsDir,
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--size',
    String(tmpfsBytes),
    '--tmpfs',
    '/tmp',
    '--dir',
    '/workspace',
    '--bind',
    paths.workspaceDir,
    '/workspace',
    '--dir',
    '/run',
    '--ro-bind',
    paths.runDir,
    '/run',
    ...mounts,
    '--chdir',
    '/workspace',
    '--clearenv',
    '--setenv',
    'PATH',
    SANDBOX_PATH,
    '--setenv',
    'HOME',
    '/workspace',
    '--setenv',
    'JOB_PATH',
    '/run/job.json',
    '--setenv',
    'LLM_SOCKET',
    '/run/llm.sock',
    ...env.flatMap(([key, value]) => ['--setenv', key, value]),
    '--cap-drop',
    'ALL',
    '--',
    node,
    '/run/agent-runtime.mjs',
  ];
}

export class BwrapDriver implements SandboxDriver {
  readonly kind = 'bwrap' as const;
  private readonly options: BwrapDriverOptions;

  constructor(options: BwrapDriverOptions) {
    this.options = options;
  }

  async create(context: SandboxContext): Promise<void> {
    if (context.spec.network.mode !== 'llm-proxy') {
      throw new Error('当前版本只支持 llm-proxy 网络模式');
    }
    const realRootfsDir = validateRootfsDir(context.spec.rootfsRef, this.options.rootfsRoot);
    profileEnv(context.spec.env);
    mountArgs(context, realRootfsDir, this.options.allowedMountRoots ?? []);

    mkdirSync(context.workspaceDir, { recursive: true, mode: 0o700 });
    mkdirSync(context.runDir, { recursive: true, mode: 0o700 });
    const runtimeTarget = join(context.runDir, 'agent-runtime.mjs');
    copyFileSync(this.options.runtimePath, runtimeTarget);
    chmodSync(runtimeTarget, 0o444);
  }

  async exec(
    context: SandboxContext,
    input: ExecInput,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<ExecResult> {
    if (!context.llm.socketPath) {
      throw new Error('bwrap 沙箱缺少 LLM 代理套接字');
    }

    const args = buildBwrapArgs(
      context,
      {
        rootfsDir: context.spec.rootfsRef,
        workspaceDir: context.workspaceDir,
        runDir: context.runDir,
        sandboxId: context.sandboxId,
      },
      this.options.sandboxNode,
      {
        rootfsRoot: this.options.rootfsRoot,
        allowedMountRoots: this.options.allowedMountRoots,
      },
    );

    const jobPath = join(context.runDir, 'job.json');
    try {
      rmSync(jobPath, { force: true });
      writeFileSync(
        jobPath,
        JSON.stringify({
          jobId: input.jobId,
          stepKey: input.stepKey,
          stepName: input.stepName,
          agentName: input.agentName,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          model: input.model,
          timeoutSeconds: input.timeoutSeconds,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      try {
        chmodSync(jobPath, 0o600);
      } catch {
        // Best effort on POSIX filesystems.
      }

      return await runAgentProcess({
        command: this.options.bwrapPath,
        args,
        cwd: context.workspaceDir,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME ?? '/root',
        },
        input,
        signal,
        onEvent,
      });
    } finally {
      rmSync(jobPath, { force: true });
    }
  }

  async stop(context: SandboxContext): Promise<void> {
    rmSync(context.workspaceDir, { recursive: true, force: true });
    rmSync(context.runDir, { recursive: true, force: true });
  }
}

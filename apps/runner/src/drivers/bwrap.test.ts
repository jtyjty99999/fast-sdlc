import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBwrapArgs, validateRootfsDir } from './bwrap';
import type { SandboxContext } from './types';

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeContext(rootfsRef: string, overrides?: Partial<SandboxContext['spec']>): SandboxContext {
  return {
    sandboxId: 'sbx_test_1',
    workspaceDir: '/tmp/ws',
    runDir: '/tmp/run',
    spec: {
      rootfsRef,
      resources: { cpu: 2, memoryMb: 2048, pids: 256, diskMb: 4096, tmpfsMb: 128 },
      network: { mode: 'llm-proxy', allowlist: [] },
      mounts: [],
      env: ['NODE_ENV=test', 'CI=1'],
      ...overrides,
    },
    llm: { socketPath: '/tmp/run/llm.sock' },
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('bwrap security policy & args', () => {
  it('builds safe args with ro-bind /run and bounded tmpfs size', () => {
    const rootBase = makeTempDir('autosdd-rootfs-root-');
    const rootfs = join(rootBase, 'node22');
    mkdirSync(rootfs, { recursive: true });

    const args = buildBwrapArgs(
      makeContext(rootfs),
      { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_test_1' },
      'node',
      { rootfsRoot: rootBase },
    );

    expect(args).toContain('--unshare-all');
    expect(args).toContain('--cap-drop');
    expect(args).toContain('--clearenv');

    const tmpfsSizeIdx = args.indexOf('--size');
    expect(tmpfsSizeIdx).toBeGreaterThan(-1);
    expect(args[tmpfsSizeIdx + 1]).toBe(String(128 * 1024 * 1024));
    expect(args[tmpfsSizeIdx + 2]).toBe('--tmpfs');
    expect(args[tmpfsSizeIdx + 3]).toBe('/tmp');

    const runTargetIdx = args.lastIndexOf('/run');
    expect(args[runTargetIdx - 2]).toBe('--ro-bind');
    expect(args[runTargetIdx - 1]).toBe('/tmp/run');
  });

  it('rejects host root and rootfs outside RUNNER_ROOTFS_ROOT', () => {
    const rootBase = makeTempDir('autosdd-rootfs-root-');
    const outside = makeTempDir('autosdd-rootfs-outside-');

    expect(() => validateRootfsDir('/')).toThrow(/受保护目录/);
    expect(() => validateRootfsDir(outside, rootBase)).toThrow(/RUNNER_ROOTFS_ROOT/);
    expect(() => validateRootfsDir(rootBase, rootBase)).toThrow(/RUNNER_ROOTFS_ROOT/);
  });

  it('rejects custom mounts by default and enforces allowlist, reserved prefixes, and symlink containment', () => {
    const rootBase = makeTempDir('autosdd-rootfs-root-');
    const rootfs = join(rootBase, 'node22');
    mkdirSync(join(rootfs, 'opt', 'data'), { recursive: true });
    mkdirSync(join(rootfs, 'etc'), { recursive: true });
    writeFileSync(join(rootfs, 'etc', 'passwd'), '');

    const allowedRoot = makeTempDir('autosdd-mount-allowed-');
    const allowedSrc = join(allowedRoot, 'repo');
    mkdirSync(allowedSrc, { recursive: true });
    const outsideSrc = makeTempDir('autosdd-mount-outside-');

    // No allowedMountRoots -> reject
    expect(() =>
      buildBwrapArgs(
        makeContext(rootfs, {
          mounts: [{ source: allowedSrc, target: '/opt/data', mode: 'ro' }],
        }),
        { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
        'node',
      ),
    ).toThrow(/RUNNER_ALLOWED_MOUNT_ROOTS/);

    // Source outside allowedMountRoots -> reject
    expect(() =>
      buildBwrapArgs(
        makeContext(rootfs, {
          mounts: [{ source: outsideSrc, target: '/opt/data', mode: 'ro' }],
        }),
        { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
        'node',
        { allowedMountRoots: [allowedRoot] },
      ),
    ).toThrow(/白名单/);

    // Reserved trailing slash & subpaths -> reject
    for (const badTarget of ['/etc/', '/etc/passwd', '/run/job.json', '/workspace/sub', '/']) {
      expect(() =>
        buildBwrapArgs(
          makeContext(rootfs, {
            mounts: [{ source: allowedSrc, target: badTarget, mode: 'ro' }],
          }),
          { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
          'node',
          { allowedMountRoots: [allowedRoot] },
        ),
      ).toThrow();
    }

    // Symlink escape inside rootfs -> reject
    symlinkSync(outsideSrc, join(rootfs, 'opt', 'escape'));
    expect(() =>
      buildBwrapArgs(
        makeContext(rootfs, {
          mounts: [{ source: allowedSrc, target: '/opt/escape', mode: 'ro' }],
        }),
        { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
        'node',
        { allowedMountRoots: [allowedRoot] },
      ),
    ).toThrow(/越界/);

    // Valid allowlisted mount -> accept
    const args = buildBwrapArgs(
      makeContext(rootfs, {
        mounts: [{ source: allowedSrc, target: '/opt/data', mode: 'ro' }],
      }),
      { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
      'node',
      { allowedMountRoots: [allowedRoot] },
    );
    expect(args).toContain('/opt/data');
  });

  it('rejects dangerous env vars and non-llm-proxy modes', () => {
    const rootBase = makeTempDir('autosdd-rootfs-root-');
    const rootfs = join(rootBase, 'node22');
    mkdirSync(rootfs, { recursive: true });

    for (const envEntry of [
      'LD_AUDIT=/evil.so',
      'NODE_OPTIONS=--require=/evil.js',
      'NODE_EXTRA_CA_CERTS=/ca.pem',
      'HTTP_PROXY=http://evil',
      'LLM_SOCKET=/tmp/x',
    ]) {
      expect(() =>
        buildBwrapArgs(
          makeContext(rootfs, { env: [envEntry] }),
          { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
          'node',
        ),
      ).toThrow(/受保护的环境变量/);
    }

    expect(() =>
      buildBwrapArgs(
        makeContext(rootfs, { network: { mode: 'none', allowlist: [] } }),
        { rootfsDir: rootfs, workspaceDir: '/tmp/ws', runDir: '/tmp/run', sandboxId: 'sbx_1' },
        'node',
      ),
    ).toThrow(/llm-proxy/);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SandboxProfile } from '@autosdd/shared';
import { SandboxProfileModal } from './SandboxProfileModal';
import { ToastProvider } from './ui/Toast';

function makeProfile(overrides: Partial<SandboxProfile> = {}): SandboxProfile {
  return {
    id: 'sbp_default_node22',
    name: 'Node 22 沙箱',
    description: '通用 Node 22 执行环境',
    rootfsRef: '/var/lib/autosdd/rootfs/node22',
    resources: { cpu: 2, memoryMb: 2048, pids: 256, diskMb: 4096, tmpfsMb: 256 },
    network: { mode: 'llm-proxy', allowlist: ['api.example.com'] },
    tools: {
      exec: { allow: ['node'], deny: [], timeoutSeconds: 120, maxOutputBytes: 1_048_576 },
      fs: { read: ['/workspace'], write: ['/workspace'] },
      maxToolCalls: 200,
    },
    mounts: [],
    env: ['NODE_ENV=production'],
    artifacts: { include: [], exclude: [], maxBytes: 52_428_800 },
    ttlSeconds: 7200,
    idleTimeoutSeconds: 600,
    approvalTtlSeconds: 1800,
    status: 'ACTIVE',
    sandboxCount: 0,
    createdAt: '2026-10-01T08:00:00.000Z',
    updatedAt: '2026-10-01T08:00:00.000Z',
    ...overrides,
  };
}

function renderModal(profile?: SandboxProfile | null) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <SandboxProfileModal open profile={profile ?? null} onClose={() => undefined} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function stubFetch(data: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ ok: true, data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function payloadOf(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SandboxProfileModal', () => {
  it('requires a name and a rootfs path', async () => {
    // Arrange
    const user = userEvent.setup();
    renderModal();

    // Act
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    // Assert
    expect(await screen.findByText('名称与 rootfs 路径为必填项。')).toBeInTheDocument();
  });

  it('validates CPU, memory, and TTL ranges', async () => {
    // Arrange
    const user = userEvent.setup();
    renderModal();
    const submit = screen.getByRole('button', { name: '保存配置' });
    await user.type(screen.getByLabelText('名称'), '测试沙箱');

    // Act & Assert: CPU
    await user.clear(screen.getByLabelText('CPU 核数'));
    await user.type(screen.getByLabelText('CPU 核数'), '9');
    await user.click(submit);
    expect(await screen.findByText('CPU 核数必须是 1–8 之间的整数。')).toBeInTheDocument();

    // Act & Assert: memory
    await user.clear(screen.getByLabelText('CPU 核数'));
    await user.type(screen.getByLabelText('CPU 核数'), '2');
    await user.clear(screen.getByLabelText('内存 (MB)'));
    await user.type(screen.getByLabelText('内存 (MB)'), '128');
    await user.click(submit);
    expect(await screen.findByText('内存必须是 256–16384 MB 之间的整数。')).toBeInTheDocument();

    // Act & Assert: TTL
    await user.clear(screen.getByLabelText('内存 (MB)'));
    await user.type(screen.getByLabelText('内存 (MB)'), '2048');
    await user.clear(screen.getByLabelText('TTL (秒)'));
    await user.type(screen.getByLabelText('TTL (秒)'), '10');
    await user.click(submit);
    expect(await screen.findByText('TTL 必须是 60–86400 秒之间的整数。')).toBeInTheDocument();
  });

  it('creates a profile with defaults', async () => {
    // Arrange
    const user = userEvent.setup();
    const fetchMock = stubFetch(makeProfile({ name: '测试沙箱' }));
    renderModal();

    // Act
    await user.type(screen.getByLabelText('名称'), '测试沙箱');
    await user.clear(screen.getByLabelText('Rootfs 路径'));
    await user.type(screen.getByLabelText('Rootfs 路径'), '/srv/rootfs/test');
    await user.selectOptions(screen.getByLabelText('网络模式'), 'none');
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    // Assert
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sandbox-profiles');
    const payload = payloadOf(fetchMock);
    expect(payload).toMatchObject({
      name: '测试沙箱',
      rootfsRef: '/srv/rootfs/test',
      network: { mode: 'none', allowlist: [] },
      ttlSeconds: 7200,
      status: 'ACTIVE',
    });
    expect(payload.resources).toMatchObject({ cpu: 2, memoryMb: 2048, pids: 256 });
  });

  it('preserves nested policy fields when editing', async () => {
    // Arrange
    const user = userEvent.setup();
    const profile = makeProfile();
    const fetchMock = stubFetch(profile);
    renderModal(profile);

    // Act
    await user.clear(screen.getByLabelText('CPU 核数'));
    await user.type(screen.getByLabelText('CPU 核数'), '4');
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    // Assert
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/sandbox-profiles/${profile.id}`);
    const payload = payloadOf(fetchMock);
    expect(payload.resources).toMatchObject({ cpu: 4, memoryMb: 2048, pids: 256 });
    expect(payload.tools).toEqual(profile.tools);
    expect(payload.env).toEqual(['NODE_ENV=production']);
    expect(payload.network).toEqual(profile.network);
  });

  it('requires and submits allowlist domains when proxy network mode is selected', async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch(makeProfile({ network: { mode: 'proxy', allowlist: ['registry.npmjs.org'] } }));
    renderModal(null);

    await user.type(screen.getByLabelText('名称'), '代理沙箱');
    await user.selectOptions(screen.getByLabelText('网络模式'), 'proxy');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    expect(await screen.findByText('白名单代理模式至少需要填写一个域名。')).toBeInTheDocument();

    await user.type(screen.getByLabelText('代理域名白名单'), 'registry.npmjs.org\ngithub.com');
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const payload = payloadOf(fetchMock);
    expect(payload.network).toEqual({
      mode: 'proxy',
      allowlist: ['registry.npmjs.org', 'github.com'],
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SandboxHostCreated } from '@autosdd/shared';
import { SandboxHostModal } from './SandboxHostModal';
import { ToastProvider } from './ui/Toast';
import { makeSandboxHost } from '../test/fixtures';

function renderModal(options: { host?: ReturnType<typeof makeSandboxHost> | null; onCreated?: (created: SandboxHostCreated) => void } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <SandboxHostModal
          open
          host={options.host ?? null}
          onClose={() => undefined}
          onCreated={options.onCreated ?? (() => undefined)}
        />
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

describe('SandboxHostModal', () => {
  it('requires a name, an http endpoint, and a valid capacity', async () => {
    // Arrange
    const user = userEvent.setup();
    renderModal();
    const submit = screen.getByRole('button', { name: '登记主机' });

    // Act & Assert: empty name
    await user.click(submit);
    expect(await screen.findByText('主机名称不能为空。')).toBeInTheDocument();

    // Act & Assert: invalid endpoint
    await user.type(screen.getByLabelText('名称'), 'runner-01');
    await user.clear(screen.getByLabelText('运行器地址'));
    await user.type(screen.getByLabelText('运行器地址'), 'ftp://runner');
    await user.click(submit);
    expect(await screen.findByText('运行器地址必须是 http(s) URL。')).toBeInTheDocument();

    // Act & Assert: capacity out of range
    await user.clear(screen.getByLabelText('运行器地址'));
    await user.type(screen.getByLabelText('运行器地址'), 'http://127.0.0.1:4300');
    await user.clear(screen.getByLabelText('并发容量'));
    await user.type(screen.getByLabelText('并发容量'), '0');
    await user.click(submit);
    expect(await screen.findByText('并发容量必须是 1–64 之间的整数。')).toBeInTheDocument();
  });

  it('rejects a token shorter than 16 characters', async () => {
    // Arrange
    const user = userEvent.setup();
    renderModal();

    // Act
    await user.type(screen.getByLabelText('名称'), 'runner-01');
    await user.type(screen.getByLabelText(/访问令牌/), 'short');
    await user.click(screen.getByRole('button', { name: '登记主机' }));

    // Assert
    expect(
      await screen.findByText('访问令牌至少 16 个字符，或留空由服务端生成。'),
    ).toBeInTheDocument();
  });

  it('creates a host and reports the one-time token', async () => {
    // Arrange
    const user = userEvent.setup();
    const created = { host: makeSandboxHost(), token: 'a'.repeat(64) };
    const fetchMock = stubFetch(created);
    const onCreated = vi.fn();
    renderModal({ onCreated });

    // Act
    await user.type(screen.getByLabelText('名称'), 'runner-01');
    await user.clear(screen.getByLabelText('运行器地址'));
    await user.type(screen.getByLabelText('运行器地址'), 'http://127.0.0.1:4300');
    await user.type(screen.getByLabelText(/访问令牌/), 'runner-token-0123456789');
    await user.clear(screen.getByLabelText('并发容量'));
    await user.type(screen.getByLabelText('并发容量'), '4');
    await user.click(screen.getByRole('button', { name: '登记主机' }));

    // Assert
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sandbox-hosts');
    expect(payloadOf(fetchMock)).toEqual({
      name: 'runner-01',
      endpoint: 'http://127.0.0.1:4300',
      token: 'runner-token-0123456789',
      capacity: 4,
      labels: {},
    });
  });

  it('keeps the stored token when editing and the field is left blank', async () => {
    // Arrange
    const user = userEvent.setup();
    const host = makeSandboxHost({ labels: { zone: 'local' } });
    const fetchMock = stubFetch(makeSandboxHost({ name: 'runner-02' }));
    renderModal({ host });

    // Act
    await user.clear(screen.getByLabelText('名称'));
    await user.type(screen.getByLabelText('名称'), 'runner-02');
    await user.click(screen.getByRole('button', { name: '保存主机' }));

    // Assert
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/sandbox-hosts/${host.id}`);
    const payload = payloadOf(fetchMock);
    expect(payload.name).toBe('runner-02');
    expect(payload).not.toHaveProperty('token');
    expect(payload.labels).toEqual({ zone: 'local' });
  });
});

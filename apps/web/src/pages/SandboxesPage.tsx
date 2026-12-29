import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  SANDBOX_ACTIVE_STATUSES,
  SANDBOX_DRIVER_LABELS,
  SANDBOX_NETWORK_MODE_LABELS,
  type Sandbox,
  type SandboxHost,
  type SandboxHostCreated,
  type SandboxProfile,
} from '@autosdd/shared';
import { api, errorMessage } from '../lib/api';
import { formatDate } from '../lib/format';
import { SandboxHostModal } from '../components/SandboxHostModal';
import { SandboxProfileModal } from '../components/SandboxProfileModal';
import { Button } from '../components/ui/Button';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { EmptyState, ErrorBlock, LoadingBlock } from '../components/ui/Feedback';
import { Modal } from '../components/ui/Modal';
import { StatusBadge } from '../components/ui/StatusBadge';
import { Tabs } from '../components/ui/Tabs';
import { useToast } from '../components/ui/Toast';

type PageTab = 'instances' | 'hosts' | 'profiles';

const TAB_ITEMS = [
  { key: 'instances' as const, label: '沙箱实例' },
  { key: 'hosts' as const, label: '主机' },
  { key: 'profiles' as const, label: '沙箱配置' },
];

const ACTIVE = new Set<string>(SANDBOX_ACTIVE_STATUSES);

function isActive(sandbox: Sandbox): boolean {
  return ACTIVE.has(sandbox.status);
}

export function SandboxesPage() {
  const [tab, setTab] = useState<PageTab>('instances');
  const queryClient = useQueryClient();
  const toast = useToast();

  const [hostModal, setHostModal] = useState<{ open: boolean; host: SandboxHost | null }>({
    open: false,
    host: null,
  });
  const [profileModal, setProfileModal] = useState<{
    open: boolean;
    profile: SandboxProfile | null;
  }>({ open: false, profile: null });
  const [deletingHost, setDeletingHost] = useState<SandboxHost | null>(null);
  const [deletingProfile, setDeletingProfile] = useState<SandboxProfile | null>(null);
  const [deletingSandbox, setDeletingSandbox] = useState<Sandbox | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [createdHost, setCreatedHost] = useState<SandboxHostCreated | null>(null);

  const overview = useQuery({
    queryKey: ['sandboxes-overview'],
    queryFn: api.sandboxes.overview,
    refetchInterval: 15_000,
  });
  const sandboxes = useQuery({
    queryKey: ['sandboxes', 'list'],
    queryFn: () => api.sandboxes.list(),
    refetchInterval: (query) =>
      (query.state.data ?? []).some(isActive) ? 5000 : false,
  });
  const hosts = useQuery({
    queryKey: ['sandbox-hosts'],
    queryFn: api.sandboxes.hosts.list,
  });
  const profiles = useQuery({
    queryKey: ['sandbox-profiles'],
    queryFn: () => api.sandboxes.profiles.list(),
  });

  const invalidateHosts = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['sandbox-hosts'] }),
      queryClient.invalidateQueries({ queryKey: ['sandboxes-overview'] }),
    ]);
  };

  const invalidateProfiles = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['sandbox-profiles'] }),
      queryClient.invalidateQueries({ queryKey: ['sandboxes-overview'] }),
    ]);
  };

  const invalidateSandboxes = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['sandboxes'] }),
      queryClient.invalidateQueries({ queryKey: ['sandboxes-overview'] }),
      queryClient.invalidateQueries({ queryKey: ['sandbox-hosts'] }),
      queryClient.invalidateQueries({ queryKey: ['sandbox-profiles'] }),
    ]);
  };

  const stopSandbox = useMutation({
    mutationFn: (sandbox: Sandbox) => api.sandboxes.stop(sandbox.id),
    onMutate: (sandbox) => setStoppingId(sandbox.id),
    onSuccess: async () => {
      await invalidateSandboxes();
      toast.success('沙箱已停止');
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => setStoppingId(null),
  });

  const removeSandbox = useMutation({
    mutationFn: (id: string) => api.sandboxes.remove(id),
    onSuccess: async () => {
      await invalidateSandboxes();
      toast.success('沙箱记录已删除');
      setDeletingSandbox(null);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const checkHost = useMutation({
    mutationFn: (host: SandboxHost) => api.sandboxes.hosts.check(host.id),
    onMutate: (host) => setCheckingId(host.id),
    onSuccess: async (result) => {
      await invalidateHosts();
      if (result.ok) {
        toast.success(
          `运行器在线 · ${result.driver ? SANDBOX_DRIVER_LABELS[result.driver] : '未知驱动'} · ${result.latencyMs} ms`,
        );
      } else {
        toast.error(result.error ?? '运行器不可达');
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => setCheckingId(null),
  });

  const [togglingHostId, setTogglingHostId] = useState<string | null>(null);

  const toggleHost = useMutation({
    mutationFn: async (host: SandboxHost) => {
      if (host.status === 'DRAINING') {
        // Move out of DRAINING then verify runner liveness instead of forcing ONLINE blindly.
        await api.sandboxes.hosts.setStatus(host.id, 'OFFLINE');
        return api.sandboxes.hosts.check(host.id);
      }
      await api.sandboxes.hosts.setStatus(host.id, 'DRAINING');
      return null;
    },
    onMutate: (host) => setTogglingHostId(host.id),
    onSuccess: async (checkResult) => {
      await invalidateHosts();
      if (checkResult === null) {
        toast.success('主机已设为排空');
      } else if (checkResult.ok) {
        toast.success('健康检查通过，主机已恢复在线接单');
      } else {
        toast.error(`已退出排空，但运行器不可达：${checkResult.error ?? '未知错误'}`);
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => setTogglingHostId(null),
  });

  const removeHost = useMutation({
    mutationFn: (id: string) => api.sandboxes.hosts.remove(id),
    onSuccess: async () => {
      await invalidateHosts();
      toast.success('主机已删除');
      setDeletingHost(null);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const removeProfile = useMutation({
    mutationFn: (id: string) => api.sandboxes.profiles.remove(id),
    onSuccess: async () => {
      await invalidateProfiles();
      toast.success('沙箱配置已删除');
      setDeletingProfile(null);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const counts = overview.data?.counts;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <div className="eyebrow">Sandbox runtime</div>
          <h1>沙箱管理</h1>
          <div className="sub">
            远程运行器上的隔离执行环境。Agent 在沙箱内运行，模型调用经 LLM 网关转发，密钥不会进入沙箱。
          </div>
        </div>
        <div className="row">
          {tab === 'instances' ? null : tab === 'hosts' ? (
            <Button variant="primary" onClick={() => setHostModal({ open: true, host: null })}>
              + 登记主机
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={() => setProfileModal({ open: true, profile: null })}
            >
              + 新建配置
            </Button>
          )}
        </div>
      </div>

      <div className="toolbar">
        <Tabs items={TAB_ITEMS} value={tab} onChange={setTab} />
        <span className="small muted">
          {counts
            ? `${counts.hostsOnline}/${counts.hostsTotal} 主机在线 · ${counts.activeSandboxes} 个活跃沙箱 · ${counts.profiles} 个配置`
            : ''}
        </span>
      </div>

      {tab === 'instances' ? (
        <InstancesPanel
          query={sandboxes}
          onStop={(sandbox) => stopSandbox.mutate(sandbox)}
          onDelete={setDeletingSandbox}
          stoppingId={stoppingId}
        />
      ) : null}

      {tab === 'hosts' ? (
        <HostsPanel
          query={hosts}
          checkingId={checkingId}
          togglingId={togglingHostId}
          onCheck={(host) => checkHost.mutate(host)}
          onEdit={(host) => setHostModal({ open: true, host })}
          onToggle={(host) => toggleHost.mutate(host)}
          onDelete={setDeletingHost}
        />
      ) : null}

      {tab === 'profiles' ? (
        <ProfilesPanel
          query={profiles}
          onEdit={(profile) => setProfileModal({ open: true, profile })}
          onDelete={setDeletingProfile}
        />
      ) : null}

      <SandboxHostModal
        open={hostModal.open}
        host={hostModal.host}
        onClose={() => setHostModal({ open: false, host: null })}
        onCreated={(created) => {
          setCreatedHost(created);
          setHostModal({ open: false, host: null });
        }}
      />
      <SandboxProfileModal
        open={profileModal.open}
        profile={profileModal.profile}
        onClose={() => setProfileModal({ open: false, profile: null })}
      />

      <Modal
        open={createdHost !== null}
        title="保存运行器访问令牌"
        dismissible={false}
        onClose={() => setCreatedHost(null)}
        footer={
          <>
            <Button
              onClick={() => {
                if (!createdHost?.token) return;
                void navigator.clipboard
                  ?.writeText(createdHost.token)
                  .then(() => toast.success('令牌已复制到剪贴板'))
                  .catch(() => toast.error('无法访问剪贴板，请手动选中复制'));
              }}
            >
              复制令牌
            </Button>
            <Button variant="primary" onClick={() => setCreatedHost(null)}>
              我已保存
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="issue issue-warning">
            <span className="issue-lv">注意</span>
            <span>令牌只显示这一次。请把它配置到运行器的 RUNNER_TOKEN 环境变量中。</span>
          </div>
          <input
            className="input"
            readOnly
            aria-label="运行器访问令牌"
            value={createdHost?.token ?? ''}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      </Modal>

      <ConfirmDialog
        open={deletingSandbox !== null}
        title="删除沙箱记录"
        description={`确定删除「${deletingSandbox?.id ?? ''}」的沙箱记录？仅已停止的实例可删除。`}
        busy={removeSandbox.isPending}
        onCancel={() => setDeletingSandbox(null)}
        onConfirm={() => deletingSandbox && removeSandbox.mutate(deletingSandbox.id)}
      />
      <ConfirmDialog
        open={deletingHost !== null}
        title="删除沙箱主机"
        description={`确定删除「${deletingHost?.name ?? ''}」？主机上存在沙箱实例时会被拒绝。`}
        busy={removeHost.isPending}
        onCancel={() => setDeletingHost(null)}
        onConfirm={() => deletingHost && removeHost.mutate(deletingHost.id)}
      />
      <ConfirmDialog
        open={deletingProfile !== null}
        title="删除沙箱配置"
        description={`确定删除「${deletingProfile?.name ?? ''}」？被工作流或实例引用的配置会被拒绝。`}
        busy={removeProfile.isPending}
        onCancel={() => setDeletingProfile(null)}
        onConfirm={() => deletingProfile && removeProfile.mutate(deletingProfile.id)}
      />
    </div>
  );
}

interface InstancesPanelProps {
  query: UseQueryResult<Sandbox[]>;
  stoppingId: string | null;
  onStop: (sandbox: Sandbox) => void;
  onDelete: (sandbox: Sandbox) => void;
}

function InstancesPanel({ query, stoppingId, onStop, onDelete }: InstancesPanelProps) {
  if (query.isLoading) return <LoadingBlock label="加载沙箱实例…" />;
  if (query.isError) return <ErrorBlock message={errorMessage(query.error)} />;
  const items = query.data ?? [];
  if (items.length === 0) {
    return (
      <EmptyState
        icon="▣"
        title="还没有沙箱实例"
        description="为工作流绑定沙箱配置并运行任务后，这里会显示每次运行的沙箱。"
      />
    );
  }
  return (
    <section className="panel">
      <div className="list">
        {items.map((sandbox) => (
          <div className="list-row" key={sandbox.id}>
            <span className="lr-ic model">▣</span>
            <div className="lr-main">
              <div className="lr-title">
                {sandbox.profileName}
                <StatusBadge status={sandbox.status} plain />
                {sandbox.error ? <span className="badge badge-failed">异常</span> : null}
              </div>
              <div className="lr-desc">
                {sandbox.hostName} · {sandbox.jobCount} 个作业 · 创建于{' '}
                {formatDate(sandbox.createdAt)}
                {sandbox.expiresAt ? ` · 过期 ${formatDate(sandbox.expiresAt)}` : ''}
              </div>
              {sandbox.error ? <div className="lr-desc">{sandbox.error}</div> : null}
            </div>
            <div className="lr-actions">
              <Link className="btn btn-ghost btn-sm" to={`/tasks/${sandbox.taskId}`}>
                任务
              </Link>
              {isActive(sandbox) ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onStop(sandbox)}
                  disabled={stoppingId !== null}
                >
                  {stoppingId === sandbox.id ? '停止中…' : '停止'}
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => onDelete(sandbox)}>
                  删除
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

interface HostsPanelProps {
  query: UseQueryResult<SandboxHost[]>;
  checkingId: string | null;
  togglingId: string | null;
  onCheck: (host: SandboxHost) => void;
  onEdit: (host: SandboxHost) => void;
  onToggle: (host: SandboxHost) => void;
  onDelete: (host: SandboxHost) => void;
}

function HostsPanel({
  query,
  checkingId,
  togglingId,
  onCheck,
  onEdit,
  onToggle,
  onDelete,
}: HostsPanelProps) {
  if (query.isLoading) return <LoadingBlock label="加载沙箱主机…" />;
  if (query.isError) return <ErrorBlock message={errorMessage(query.error)} />;
  const items = query.data ?? [];
  if (items.length === 0) {
    return (
      <EmptyState
        icon="◫"
        title="还没有登记主机"
        description="先在一台 Linux 主机上启动运行器（apps/runner），再登记它的地址与令牌。"
      />
    );
  }
  return (
    <section className="panel">
      <div className="list">
        {items.map((host) => (
          <div className="list-row" key={host.id}>
            <span className="lr-ic model">◫</span>
            <div className="lr-main">
              <div className="lr-title">
                {host.name}
                <StatusBadge status={host.status} plain />
                {host.driver ? (
                  <span className="badge badge-plain">{SANDBOX_DRIVER_LABELS[host.driver]}</span>
                ) : null}
              </div>
              <div className="lr-desc">
                {host.endpoint} · 占用 {host.activeSandboxes}/{host.capacity} ·{' '}
                {host.version ? `版本 ${host.version}` : '版本未知'} · 心跳{' '}
                {formatDate(host.lastHeartbeatAt)}
              </div>
            </div>
            <div className="lr-actions">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onCheck(host)}
                disabled={checkingId !== null}
              >
                {checkingId === host.id ? '检测中…' : '检测连接'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onEdit(host)}>
                编辑
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onToggle(host)}
                disabled={
                  host.status === 'REVOKED' ||
                  host.status === 'OFFLINE' ||
                  togglingId !== null
                }
              >
                {togglingId === host.id
                  ? '处理中…'
                  : host.status === 'DRAINING'
                    ? '恢复接单'
                    : '排空'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onDelete(host)}>
                删除
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

interface ProfilesPanelProps {
  query: UseQueryResult<SandboxProfile[]>;
  onEdit: (profile: SandboxProfile) => void;
  onDelete: (profile: SandboxProfile) => void;
}

function ProfilesPanel({ query, onEdit, onDelete }: ProfilesPanelProps) {
  if (query.isLoading) return <LoadingBlock label="加载沙箱配置…" />;
  if (query.isError) return <ErrorBlock message={errorMessage(query.error)} />;
  const items = query.data ?? [];
  if (items.length === 0) {
    return (
      <EmptyState
        icon="◈"
        title="还没有沙箱配置"
        description="配置决定 rootfs、资源上限、网络模式与 TTL；工作流绑定后才会启用沙箱执行。"
      />
    );
  }
  return (
    <section className="panel">
      <div className="list">
        {items.map((profile) => (
          <div className="list-row" key={profile.id}>
            <span className="lr-ic model">◈</span>
            <div className="lr-main">
              <div className="lr-title">
                {profile.name}
                <StatusBadge status={profile.status} plain />
                <span className="badge badge-plain">
                  {SANDBOX_NETWORK_MODE_LABELS[profile.network.mode]}
                </span>
              </div>
              <div className="lr-desc">
                {profile.rootfsRef} · {profile.resources.cpu} vCPU /{' '}
                {profile.resources.memoryMb} MB · TTL {profile.ttlSeconds}s ·{' '}
                {profile.sandboxCount} 个实例
              </div>
              {profile.description ? (
                <div className="lr-desc">{profile.description}</div>
              ) : null}
            </div>
            <div className="lr-actions">
              <Button size="sm" variant="ghost" onClick={() => onEdit(profile)}>
                编辑
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onDelete(profile)}>
                删除
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

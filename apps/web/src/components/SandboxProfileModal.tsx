import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  SANDBOX_NETWORK_MODES,
  SANDBOX_NETWORK_MODE_LABELS,
  type SandboxNetworkMode,
  type SandboxProfile,
  type SandboxProfileInput,
} from '@autosdd/shared';
import { api, errorMessage } from '../lib/api';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Field } from './ui/Field';
import { useToast } from './ui/Toast';

interface SandboxProfileModalProps {
  open: boolean;
  profile?: SandboxProfile | null;
  onClose: () => void;
}

interface FormState {
  name: string;
  description: string;
  rootfsRef: string;
  cpu: string;
  memoryMb: string;
  ttlSeconds: string;
  networkMode: SandboxNetworkMode;
  allowlistText: string;
  status: 'ACTIVE' | 'DISABLED';
}

const EMPTY: FormState = {
  name: '',
  description: '',
  rootfsRef: '/var/lib/autosdd/rootfs/node22',
  cpu: '2',
  memoryMb: '2048',
  ttlSeconds: '7200',
  networkMode: 'llm-proxy',
  allowlistText: '',
  status: 'ACTIVE',
};

function parseAllowlist(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,，、\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function toForm(profile: SandboxProfile): FormState {
  return {
    name: profile.name,
    description: profile.description,
    rootfsRef: profile.rootfsRef,
    cpu: String(profile.resources.cpu),
    memoryMb: String(profile.resources.memoryMb),
    ttlSeconds: String(profile.ttlSeconds),
    networkMode: profile.network.mode,
    allowlistText: profile.network.allowlist.join('\n'),
    status: profile.status,
  };
}

function buildInput(form: FormState, profile?: SandboxProfile | null): SandboxProfileInput {
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    rootfsRef: form.rootfsRef.trim(),
    resources: {
      ...(profile?.resources ?? {
        cpu: 2,
        memoryMb: 2048,
        pids: 256,
        diskMb: 4096,
        tmpfsMb: 256,
      }),
      cpu: Number(form.cpu),
      memoryMb: Number(form.memoryMb),
    },
    network: {
      mode: form.networkMode,
      allowlist:
        form.networkMode === 'proxy'
          ? parseAllowlist(form.allowlistText)
          : (profile?.network.allowlist ?? []),
    },
    tools: profile?.tools ?? {
      exec: { allow: [], deny: [], timeoutSeconds: 120, maxOutputBytes: 1_048_576 },
      fs: { read: ['/workspace'], write: ['/workspace'] },
      maxToolCalls: 200,
    },
    mounts: profile?.mounts ?? [],
    env: profile?.env ?? [],
    artifacts: profile?.artifacts ?? { include: [], exclude: [], maxBytes: 52_428_800 },
    ttlSeconds: Number(form.ttlSeconds),
    idleTimeoutSeconds: profile?.idleTimeoutSeconds ?? 600,
    approvalTtlSeconds: profile?.approvalTtlSeconds ?? 1800,
    status: form.status,
  };
}

export function SandboxProfileModal({ open, profile, onClose }: SandboxProfileModalProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState<FormState>(EMPTY);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    if (!open) {
      setForm(EMPTY);
      return;
    }
    setForm(profile ? toForm(profile) : EMPTY);
  }, [open, profile]);

  const mutation = useMutation({
    mutationFn: (input: SandboxProfileInput) =>
      profile ? api.sandboxes.profiles.update(profile.id, input) : api.sandboxes.profiles.create(input),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sandbox-profiles'] }),
        queryClient.invalidateQueries({ queryKey: ['sandboxes-overview'] }),
        queryClient.invalidateQueries({ queryKey: ['workflows'] }),
      ]);
      toast.success(profile ? '沙箱配置已更新' : '沙箱配置已创建');
      onClose();
    },
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  const update = (patch: Partial<FormState>): void => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setError(null);
    const cpu = Number(form.cpu);
    const memoryMb = Number(form.memoryMb);
    const ttlSeconds = Number(form.ttlSeconds);
    if (!form.name.trim() || !form.rootfsRef.trim()) {
      setError('名称与 rootfs 路径为必填项。');
      return;
    }
    if (!Number.isInteger(cpu) || cpu < 1 || cpu > 8) {
      setError('CPU 核数必须是 1–8 之间的整数。');
      return;
    }
    if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > 16_384) {
      setError('内存必须是 256–16384 MB 之间的整数。');
      return;
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86_400) {
      setError('TTL 必须是 60–86400 秒之间的整数。');
      return;
    }
    if (form.networkMode === 'proxy') {
      const domains = parseAllowlist(form.allowlistText);
      if (domains.length === 0) {
        setError('白名单代理模式至少需要填写一个域名。');
        return;
      }
      if (domains.length > 50 || domains.some((domain) => domain.length > 253)) {
        setError('白名单域名数量不能超过 50 个，且单个域名不超过 253 字符。');
        return;
      }
    }
    mutation.mutate(buildInput(form, profile));
  };

  return (
    <Modal
      open={open}
      title={profile ? '编辑沙箱配置' : '新建沙箱配置'}
      onClose={onClose}
      dismissible={!mutation.isPending}
      wide
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="sandbox-profile-form"
            disabled={mutation.isPending}
          >
            {mutation.isPending ? '保存中…' : '保存配置'}
          </Button>
        </>
      }
    >
      <form id="sandbox-profile-form" className="form-grid" onSubmit={submit} noValidate>
        {error ? <div className="form-error span-2">{error}</div> : null}
        <Field label="名称" htmlFor="sbp-name">
          <input
            id="sbp-name"
            className="input"
            value={form.name}
            onChange={(event) => update({ name: event.target.value })}
            placeholder="例如：Node 22 沙箱"
            maxLength={80}
          />
        </Field>
        <Field label="状态" htmlFor="sbp-status">
          <select
            id="sbp-status"
            className="select"
            value={form.status}
            onChange={(event) =>
              update({ status: event.target.value as FormState['status'] })
            }
          >
            <option value="ACTIVE">启用</option>
            <option value="DISABLED">停用</option>
          </select>
        </Field>
        <Field
          label="Rootfs 路径"
          htmlFor="sbp-rootfs"
          className="span-2"
          hint="运行器主机上预先准备的根文件系统目录，沙箱以只读方式挂载为 /。"
        >
          <input
            id="sbp-rootfs"
            className="input"
            value={form.rootfsRef}
            onChange={(event) => update({ rootfsRef: event.target.value })}
            placeholder="/var/lib/autosdd/rootfs/node22"
            maxLength={500}
          />
        </Field>
        <Field label="CPU 核数" htmlFor="sbp-cpu">
          <input
            id="sbp-cpu"
            className="input"
            type="number"
            min={1}
            max={8}
            value={form.cpu}
            onChange={(event) => update({ cpu: event.target.value })}
          />
        </Field>
        <Field label="内存 (MB)" htmlFor="sbp-memory">
          <input
            id="sbp-memory"
            className="input"
            type="number"
            min={256}
            max={16_384}
            value={form.memoryMb}
            onChange={(event) => update({ memoryMb: event.target.value })}
          />
        </Field>
        <Field label="网络模式" htmlFor="sbp-network">
          <select
            id="sbp-network"
            className="select"
            value={form.networkMode}
            onChange={(event) =>
              update({ networkMode: event.target.value as SandboxNetworkMode })
            }
          >
            {SANDBOX_NETWORK_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {SANDBOX_NETWORK_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="TTL (秒)" htmlFor="sbp-ttl" hint="沙箱实例的最长存活时间。">
          <input
            id="sbp-ttl"
            className="input"
            type="number"
            min={60}
            max={86_400}
            value={form.ttlSeconds}
            onChange={(event) => update({ ttlSeconds: event.target.value })}
          />
        </Field>
        {form.networkMode === 'proxy' ? (
          <Field
            label="代理域名白名单"
            htmlFor="sbp-allowlist"
            className="span-2"
            hint="每行或逗号分隔一个允许访问的域名（例如 registry.npmjs.org）。注意：当前 Phase 1 bwrap 驱动仅支持仅限 LLM 代理模式。"
          >
            <textarea
              id="sbp-allowlist"
              className="textarea"
              style={{ minHeight: 80 }}
              value={form.allowlistText}
              onChange={(event) => update({ allowlistText: event.target.value })}
              placeholder={'registry.npmjs.org\ngithub.com'}
            />
          </Field>
        ) : null}
        <Field label="描述" htmlFor="sbp-desc" className="span-2">
          <input
            id="sbp-desc"
            className="input"
            value={form.description}
            onChange={(event) => update({ description: event.target.value })}
            placeholder="这个执行环境适用于什么任务"
            maxLength={1000}
          />
        </Field>
      </form>
    </Modal>
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { checkHttpUrl, type SandboxHost, type SandboxHostCreated } from '@autosdd/shared';
import { api, errorMessage } from '../lib/api';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Field } from './ui/Field';
import { useToast } from './ui/Toast';

interface SandboxHostModalProps {
  open: boolean;
  host?: SandboxHost | null;
  onClose: () => void;
  onCreated: (created: SandboxHostCreated) => void;
}

interface FormState {
  name: string;
  endpoint: string;
  token: string;
  capacity: string;
}

const EMPTY: FormState = {
  name: '',
  endpoint: 'http://127.0.0.1:7071',
  token: '',
  capacity: '2',
};

function toForm(host: SandboxHost): FormState {
  return {
    name: host.name,
    endpoint: host.endpoint,
    token: '',
    capacity: String(host.capacity),
  };
}

export function SandboxHostModal({ open, host, onClose, onCreated }: SandboxHostModalProps) {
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
    setForm(host ? toForm(host) : EMPTY);
  }, [open, host]);

  const mutation = useMutation<SandboxHost | SandboxHostCreated>({
    mutationFn: () => {
      const input = {
        name: form.name.trim(),
        endpoint: form.endpoint.trim(),
        ...(form.token.trim() ? { token: form.token.trim() } : {}),
        capacity: Number(form.capacity),
        labels: host?.labels ?? {},
      };
      return host
        ? api.sandboxes.hosts.update(host.id, input)
        : api.sandboxes.hosts.create(input);
    },
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sandbox-hosts'] }),
        queryClient.invalidateQueries({ queryKey: ['sandboxes-overview'] }),
      ]);
      if (!host && 'token' in result) {
        onCreated(result);
        toast.success('主机已登记，请立即保存访问令牌');
      } else {
        toast.success('主机配置已更新');
        onClose();
      }
    },
    onError: (mutationError) => setError(errorMessage(mutationError)),
  });

  const update = (patch: Partial<FormState>): void => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setError(null);
    const capacity = Number(form.capacity);
    if (!form.name.trim()) {
      setError('主机名称不能为空。');
      return;
    }
    const urlCheck = checkHttpUrl(form.endpoint.trim());
    if (!urlCheck.ok) {
      setError(
        urlCheck.reason === 'credentials'
          ? '运行器地址不能包含用户名或密码。'
          : urlCheck.reason === 'query_or_hash'
            ? '运行器地址不能包含查询参数或锚点。'
            : '运行器地址必须是 http(s) URL。',
      );
      return;
    }
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
      setError('并发容量必须是 1–64 之间的整数。');
      return;
    }
    if (form.token.trim() !== '' && form.token.trim().length < 16) {
      setError('访问令牌至少 16 个字符，或留空由服务端生成。');
      return;
    }
    mutation.mutate();
  };

  return (
    <Modal
      open={open}
      title={host ? '编辑沙箱主机' : '登记沙箱主机'}
      onClose={onClose}
      dismissible={!mutation.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="sandbox-host-form"
            disabled={mutation.isPending}
          >
            {mutation.isPending ? '保存中…' : host ? '保存主机' : '登记主机'}
          </Button>
        </>
      }
    >
      <form id="sandbox-host-form" className="form-grid" onSubmit={submit} noValidate>
        {error ? <div className="form-error span-2">{error}</div> : null}
        <Field label="名称" htmlFor="sbh-name">
          <input
            id="sbh-name"
            className="input"
            value={form.name}
            onChange={(event) => update({ name: event.target.value })}
            placeholder="例如：runner-01"
            maxLength={80}
          />
        </Field>
        <Field label="并发容量" htmlFor="sbh-capacity">
          <input
            id="sbh-capacity"
            className="input"
            type="number"
            min={1}
            max={64}
            value={form.capacity}
            onChange={(event) => update({ capacity: event.target.value })}
          />
        </Field>
        <Field
          label="运行器地址"
          htmlFor="sbh-endpoint"
          className="span-2"
          hint="控制面通过此地址调用运行器；需与运行器的 RUNNER_HOST / RUNNER_PORT 匹配。"
        >
          <input
            id="sbh-endpoint"
            className="input"
            value={form.endpoint}
            onChange={(event) => update({ endpoint: event.target.value })}
            placeholder="http://127.0.0.1:7071"
            maxLength={500}
          />
        </Field>
        <Field
          label={host ? '访问令牌（留空保持不变）' : '访问令牌（留空自动生成）'}
          htmlFor="sbh-token"
          className="span-2"
          hint="必须与运行器环境变量 RUNNER_TOKEN 一致；接口不会回显已保存的令牌。"
        >
          <input
            id="sbh-token"
            className="input"
            type="password"
            autoComplete="off"
            value={form.token}
            onChange={(event) => update({ token: event.target.value })}
            placeholder={host ? '留空保持不变' : '至少 16 个字符'}
            maxLength={500}
          />
        </Field>
      </form>
    </Modal>
  );
}

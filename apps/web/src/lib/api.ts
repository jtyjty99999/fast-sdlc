import type {
  Agent,
  AgentDetail,
  AgentInput,
  AgentMountInput,
  ApiResponse,
  ApprovalInput,
  ContextPreview,
  KnowledgeInput,
  KnowledgeItem,
  MatchCandidate,
  MatchInput,
  Model,
  ModelInput,
  ModelTestResult,
  OverviewData,
  RunDetail,
  RunEvent,
  Sandbox,
  SandboxDetail,
  SandboxHost,
  SandboxHostCheckResult,
  SandboxHostCreated,
  SandboxHostInput,
  SandboxHostStatus,
  SandboxOverview,
  SandboxProfile,
  SandboxProfileInput,
  Skill,
  SkillInput,
  StepRun,
  Task,
  TaskDetail,
  TaskInput,
  TaskRun,
  Workflow,
  WorkflowInput,
  WorkflowStepInput,
  WorkflowSummary,
  WorkflowValidationResult,
} from '@autosdd/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

type SignalArg = AbortSignal | { signal?: AbortSignal } | undefined;

function extractSignal(arg?: SignalArg): AbortSignal | undefined {
  if (!arg) return undefined;
  if (typeof AbortSignal !== 'undefined' && arg instanceof AbortSignal) return arg;
  return typeof arg === 'object' && 'signal' in arg ? arg.signal : undefined;
}

const enc = encodeURIComponent;

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接 AutoSDD 服务，请确认后端已启动', 0, 'NETWORK_ERROR');
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new ApiError('服务返回了无法解析的响应', response.status, 'INVALID_RESPONSE');
  }

  if (!raw || typeof raw !== 'object' || !('ok' in raw)) {
    throw new ApiError('服务返回了异常的响应格式', response.status, 'INVALID_RESPONSE');
  }

  const payload = raw as ApiResponse<T>;
  if (!payload.ok) {
    throw new ApiError(
      payload.error?.message ?? '请求失败',
      response.status,
      payload.error?.code ?? 'UNKNOWN_ERROR',
      payload.error?.details,
    );
  }
  return payload.data;
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export const api = {
  overview: (arg?: SignalArg) => request<OverviewData>('/api/overview', { signal: extractSignal(arg) }),

  agents: {
    list: (q?: string, signal?: AbortSignal) =>
      request<Agent[]>(`/api/agents${query({ q })}`, { signal }),
    get: (id: string, signal?: AbortSignal) =>
      request<AgentDetail>(`/api/agents/${enc(id)}`, { signal }),
    create: (input: AgentInput) =>
      request<Agent>('/api/agents', { method: 'POST', body: input }),
    update: (id: string, input: AgentInput) =>
      request<Agent>(`/api/agents/${enc(id)}`, { method: 'PUT', body: input }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/agents/${enc(id)}`, { method: 'DELETE' }),
    setMounts: (id: string, input: AgentMountInput) =>
      request<AgentDetail>(`/api/agents/${enc(id)}/mounts`, { method: 'PUT', body: input }),
    contextPreview: (id: string, signal?: AbortSignal) =>
      request<ContextPreview>(`/api/agents/${enc(id)}/context-preview`, { signal }),
  },

  models: {
    list: (filters: { q?: string; provider?: string } = {}, signal?: AbortSignal) =>
      request<Model[]>(`/api/models${query(filters)}`, { signal }),
    get: (id: string) => request<Model>(`/api/models/${enc(id)}`),
    create: (input: ModelInput) =>
      request<Model>('/api/models', { method: 'POST', body: input }),
    update: (id: string, input: ModelInput) =>
      request<Model>(`/api/models/${enc(id)}`, { method: 'PUT', body: input }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/models/${enc(id)}`, { method: 'DELETE' }),
    setDefault: (id: string) =>
      request<Model>(`/api/models/${enc(id)}/default`, { method: 'POST' }),
    test: (id: string) =>
      request<ModelTestResult>(`/api/models/${enc(id)}/test`, { method: 'POST' }),
  },

  skills: {
    list: (filters: { q?: string; category?: string } = {}, signal?: AbortSignal) =>
      request<Skill[]>(`/api/skills${query(filters)}`, { signal }),
    get: (id: string) => request<Skill>(`/api/skills/${enc(id)}`),
    create: (input: SkillInput) =>
      request<Skill>('/api/skills', { method: 'POST', body: input }),
    update: (id: string, input: SkillInput) =>
      request<Skill>(`/api/skills/${enc(id)}`, { method: 'PUT', body: input }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/skills/${enc(id)}`, { method: 'DELETE' }),
  },

  knowledge: {
    list: (filters: { q?: string; type?: string } = {}, signal?: AbortSignal) =>
      request<KnowledgeItem[]>(`/api/knowledge${query(filters)}`, { signal }),
    get: (id: string) => request<KnowledgeItem>(`/api/knowledge/${enc(id)}`),
    create: (input: KnowledgeInput) =>
      request<KnowledgeItem>('/api/knowledge', { method: 'POST', body: input }),
    update: (id: string, input: KnowledgeInput) =>
      request<KnowledgeItem>(`/api/knowledge/${enc(id)}`, { method: 'PUT', body: input }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/knowledge/${enc(id)}`, { method: 'DELETE' }),
  },

  workflows: {
    list: (arg?: SignalArg) =>
      request<WorkflowSummary[]>('/api/workflows', { signal: extractSignal(arg) }),
    get: (id: string, signal?: AbortSignal) =>
      request<Workflow>(`/api/workflows/${enc(id)}`, { signal }),
    create: (input: WorkflowInput) =>
      request<Workflow>('/api/workflows', { method: 'POST', body: input }),
    update: (id: string, input: WorkflowInput) =>
      request<Workflow>(`/api/workflows/${enc(id)}`, { method: 'PUT', body: input }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/workflows/${enc(id)}`, { method: 'DELETE' }),
    match: (input: MatchInput, signal?: AbortSignal) =>
      request<MatchCandidate[]>('/api/workflows/match', { method: 'POST', body: input, signal }),
    validate: (id: string, steps?: WorkflowStepInput[]) =>
      request<WorkflowValidationResult>(`/api/workflows/${enc(id)}/validate`, {
        method: 'POST',
        ...(steps ? { body: { steps } } : {}),
      }),
    validateDraft: (steps: WorkflowStepInput[]) =>
      request<WorkflowValidationResult>('/api/workflows/validate', {
        method: 'POST',
        body: { steps },
      }),
  },

  tasks: {
    list: (filters: { status?: string; q?: string } = {}, signal?: AbortSignal) =>
      request<Task[]>(`/api/tasks${query(filters)}`, { signal }),
    create: (input: TaskInput) =>
      request<Task>('/api/tasks', { method: 'POST', body: input }),
    get: (id: string, signal?: AbortSignal) =>
      request<TaskDetail>(`/api/tasks/${enc(id)}`, { signal }),
    run: (id: string) => request<TaskDetail>(`/api/tasks/${enc(id)}/run`, { method: 'POST' }),
    cancel: (id: string) => request<TaskDetail>(`/api/tasks/${enc(id)}/cancel`, { method: 'POST' }),
    runs: (id: string) => request<TaskRun[]>(`/api/tasks/${enc(id)}/runs`),
  },

  runs: {
    get: (runId: string) => request<RunDetail>(`/api/runs/${enc(runId)}`),
    events: (runId: string, after = 0, limit = 1000) =>
      request<RunEvent[]>(`/api/runs/${enc(runId)}/events${query({ after, limit })}`),
    approve: (runId: string, stepRunId: string, input: ApprovalInput) =>
      request<StepRun>(`/api/runs/${enc(runId)}/steps/${enc(stepRunId)}/approval`, {
        method: 'POST',
        body: input,
      }),
  },

  sandboxes: {
    overview: (arg?: SignalArg) =>
      request<SandboxOverview>('/api/sandboxes/overview', { signal: extractSignal(arg) }),
    list: (filters: { status?: string; hostId?: string; runId?: string } = {}, signal?: AbortSignal) =>
      request<Sandbox[]>(`/api/sandboxes${query(filters)}`, { signal }),
    get: (id: string) => request<SandboxDetail>(`/api/sandboxes/${enc(id)}`),
    stop: (id: string) =>
      request<SandboxDetail>(`/api/sandboxes/${enc(id)}/stop`, { method: 'POST' }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/api/sandboxes/${enc(id)}`, { method: 'DELETE' }),

    profiles: {
      list: (filters: { q?: string; status?: string } = {}, signal?: AbortSignal) =>
        request<SandboxProfile[]>(`/api/sandbox-profiles${query(filters)}`, { signal }),
      get: (id: string) => request<SandboxProfile>(`/api/sandbox-profiles/${enc(id)}`),
      create: (input: SandboxProfileInput) =>
        request<SandboxProfile>('/api/sandbox-profiles', { method: 'POST', body: input }),
      update: (id: string, input: SandboxProfileInput) =>
        request<SandboxProfile>(`/api/sandbox-profiles/${enc(id)}`, {
          method: 'PUT',
          body: input,
        }),
      remove: (id: string) =>
        request<{ deleted: boolean }>(`/api/sandbox-profiles/${enc(id)}`, { method: 'DELETE' }),
    },

    hosts: {
      list: (arg?: SignalArg) =>
        request<SandboxHost[]>('/api/sandbox-hosts', { signal: extractSignal(arg) }),
      get: (id: string) => request<SandboxHost>(`/api/sandbox-hosts/${enc(id)}`),
      create: (input: SandboxHostInput) =>
        request<SandboxHostCreated>('/api/sandbox-hosts', { method: 'POST', body: input }),
      update: (id: string, input: SandboxHostInput) =>
        request<SandboxHost>(`/api/sandbox-hosts/${enc(id)}`, { method: 'PUT', body: input }),
      remove: (id: string) =>
        request<{ deleted: boolean }>(`/api/sandbox-hosts/${enc(id)}`, { method: 'DELETE' }),
      check: (id: string) =>
        request<SandboxHostCheckResult>(`/api/sandbox-hosts/${enc(id)}/check`, { method: 'POST' }),
      setStatus: (id: string, status: SandboxHostStatus) =>
        request<SandboxHost>(`/api/sandbox-hosts/${enc(id)}/status`, {
          method: 'POST',
          body: { status },
        }),
    },
  },
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '发生未知错误';
}

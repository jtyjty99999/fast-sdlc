import { z } from 'zod';
import {
  AGENT_STATUSES,
  APPROVAL_STATUSES,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_STEP_TIMEOUT_SECONDS,
  GATE_MODES,
  KNOWLEDGE_TYPES,
  MODEL_PROVIDERS,
  MODEL_STATUSES,
  SANDBOX_HOST_STATUSES,
  SANDBOX_NETWORK_MODES,
  SANDBOX_PROFILE_STATUSES,
  WORKFLOW_STATUSES,
} from './constants';
import { checkHttpUrl, isSafeMountTarget } from './validation';

const text = (max: number) => z.string().trim().max(max);
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const stringList = (maxItems = 50) =>
  z.array(z.string().trim().min(1).max(200)).max(maxItems);

function httpUrlField(label: string) {
  return z
    .string()
    .trim()
    .max(500)
    .superRefine((value, ctx) => {
      const result = checkHttpUrl(value);
      if (result.ok) return;
      if (result.reason === 'credentials') {
        ctx.addIssue({ code: 'custom', message: `${label} 不能包含用户名或密码` });
      } else if (result.reason === 'query_or_hash') {
        ctx.addIssue({ code: 'custom', message: `${label} 不能包含查询参数或锚点` });
      } else {
        ctx.addIssue({ code: 'custom', message: `${label} 必须是合法的 http(s) 地址` });
      }
    });
}

const httpUrl = httpUrlField('Base URL');
const endpointHttpUrl = httpUrlField('端点地址');

export const agentInputSchema = z.object({
  name: requiredText(80),
  role: requiredText(80),
  description: text(1000).default(''),
  systemPrompt: text(30_000).default(''),
  modelId: z.string().trim().min(1).max(120).optional(),
  status: z.enum(AGENT_STATUSES).default('ACTIVE'),
});
export type AgentInput = z.infer<typeof agentInputSchema>;

export const modelInputSchema = z
  .object({
    name: requiredText(80),
    provider: z.enum(MODEL_PROVIDERS),
    modelId: requiredText(120),
    baseUrl: text(500).default(''),
    apiKey: z.string().trim().max(500).optional(),
    maxTokens: z
      .number()
      .int()
      .min(1)
      .max(65_536)
      .default(DEFAULT_MODEL_MAX_TOKENS),
    status: z.enum(MODEL_STATUSES).default('ACTIVE'),
  })
  .superRefine((input, ctx) => {
    if (input.provider === 'openai' && !httpUrl.safeParse(input.baseUrl).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'OpenAI 兼容模型必须填写 http(s) Base URL',
      });
    }
    if (input.provider === 'anthropic' && input.baseUrl !== '' && !httpUrl.safeParse(input.baseUrl).success) {
      ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'Base URL 必须是 http(s) 地址' });
    }
  });
export type ModelInputSchema = z.infer<typeof modelInputSchema>;

const sandboxResourcesSchema = z.object({
  cpu: z.number().int().min(1).max(8).default(2),
  memoryMb: z.number().int().min(256).max(16_384).default(2048),
  pids: z.number().int().min(32).max(4096).default(256),
  diskMb: z.number().int().min(256).max(20_480).default(4096),
  tmpfsMb: z.number().int().min(16).max(4096).default(256),
});

const sandboxNetworkSchema = z
  .object({
    mode: z.enum(SANDBOX_NETWORK_MODES).default('llm-proxy'),
    allowlist: z.array(z.string().trim().min(1).max(253)).max(50).default([]),
  })
  .superRefine((network, ctx) => {
    if (network.mode === 'proxy' && network.allowlist.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowlist'],
        message: '白名单代理模式至少需要一个域名',
      });
    }
  });

const sandboxToolsSchema = z.object({
  exec: z
    .object({
      allow: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
      deny: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
      timeoutSeconds: z.number().int().min(1).max(3600).default(120),
      maxOutputBytes: z.number().int().min(1024).max(10_485_760).default(1_048_576),
    })
    .default({ allow: [], deny: [], timeoutSeconds: 120, maxOutputBytes: 1_048_576 }),
  fs: z
    .object({
      read: z.array(z.string().trim().min(1).max(500)).max(50).default(['/workspace']),
      write: z.array(z.string().trim().min(1).max(500)).max(50).default(['/workspace']),
    })
    .default({ read: ['/workspace'], write: ['/workspace'] }),
  maxToolCalls: z.number().int().min(1).max(500).default(200),
});

const sandboxArtifactsSchema = z.object({
  include: z.array(z.string().trim().min(1).max(300)).max(100).default([]),
  exclude: z.array(z.string().trim().min(1).max(300)).max(100).default([]),
  maxBytes: z.number().int().min(1024).max(536_870_912).default(52_428_800),
});

export const sandboxProfileInputSchema = z.object({
  name: requiredText(80),
  description: text(1000).default(''),
  rootfsRef: requiredText(500),
  resources: sandboxResourcesSchema.default({
    cpu: 2,
    memoryMb: 2048,
    pids: 256,
    diskMb: 4096,
    tmpfsMb: 256,
  }),
  network: sandboxNetworkSchema.default({ mode: 'llm-proxy', allowlist: [] }),
  tools: sandboxToolsSchema.default({
    exec: { allow: [], deny: [], timeoutSeconds: 120, maxOutputBytes: 1_048_576 },
    fs: { read: ['/workspace'], write: ['/workspace'] },
    maxToolCalls: 200,
  }),
  mounts: z
    .array(
      z.object({
        source: requiredText(500),
        target: z
          .string()
          .trim()
          .max(500)
          .refine(
            (value) => isSafeMountTarget(value),
            '挂载目标必须是不含 .. 且不为根目录的绝对路径',
          ),
        mode: z.enum(['ro', 'rw']).default('ro'),
      }),
    )
    .max(20)
    .default([]),
  env: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
  artifacts: sandboxArtifactsSchema.default({
    include: [],
    exclude: [],
    maxBytes: 52_428_800,
  }),
  ttlSeconds: z.number().int().min(60).max(86_400).default(7200),
  idleTimeoutSeconds: z.number().int().min(30).max(86_400).default(600),
  approvalTtlSeconds: z.number().int().min(60).max(86_400).default(1800),
  status: z.enum(SANDBOX_PROFILE_STATUSES).default('ACTIVE'),
});
export type SandboxProfileInputSchema = z.infer<typeof sandboxProfileInputSchema>;

export const sandboxHostInputSchema = z.object({
  name: requiredText(80),
  endpoint: endpointHttpUrl,
  token: z.string().trim().min(16).max(500).optional(),
  capacity: z.number().int().min(1).max(64).default(1),
  labels: z
    .record(z.string().trim().min(1).max(60), z.string().trim().max(200))
    .refine((value) => Object.keys(value).length <= 50, '标签数量不能超过 50 个')
    .default({}),
});
export type SandboxHostInputSchema = z.infer<typeof sandboxHostInputSchema>;

export const sandboxListQuerySchema = z.object({
  status: z.string().trim().max(40).optional(),
  hostId: z.string().trim().max(120).optional(),
  runId: z.string().trim().max(120).optional(),
});
export type SandboxListQuery = z.infer<typeof sandboxListQuerySchema>;

export const sandboxProfileListQuerySchema = z.object({
  status: z.string().trim().max(40).optional(),
  q: z.string().trim().max(200).optional(),
});
export type SandboxProfileListQuery = z.infer<typeof sandboxProfileListQuerySchema>;

export const sandboxHostStatusSchema = z.enum(SANDBOX_HOST_STATUSES);

export const agentMountInputSchema = z.object({
  skillIds: z.array(z.string().min(1)).max(50).default([]),
  knowledgeIds: z.array(z.string().min(1)).max(100).default([]),
});
export type AgentMountInput = z.infer<typeof agentMountInputSchema>;

export const skillInputSchema = z.object({
  name: requiredText(80),
  category: requiredText(40).default('通用'),
  description: text(1000).default(''),
  instructionsMd: z.string().trim().min(1).max(50_000),
});
export type SkillInput = z.infer<typeof skillInputSchema>;

export const knowledgeInputSchema = z.object({
  title: requiredText(120),
  type: z.enum(KNOWLEDGE_TYPES).default('RULE'),
  contentMd: z.string().trim().min(1).max(100_000),
  tags: stringList().default([]),
});
export type KnowledgeInput = z.infer<typeof knowledgeInputSchema>;

export const workflowStepInputSchema = z.object({
  stepKey: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
  name: requiredText(120),
  agentId: z.string().min(1),
  instructionMd: text(30_000).default(''),
  dependsOn: stringList().default([]),
  orderIndex: z.number().int().min(0).max(500).optional(),
  gateMode: z.enum(GATE_MODES).default('NONE'),
  timeoutSeconds: z.number().int().min(10).max(3600).default(DEFAULT_STEP_TIMEOUT_SECONDS),
});
export type WorkflowStepInput = z.infer<typeof workflowStepInputSchema>;

export const workflowInputSchema = z.object({
  name: requiredText(120),
  description: text(2000).default(''),
  scenario: requiredText(80),
  tags: stringList(20).default([]),
  matchKeywords: stringList(30).default([]),
  status: z.enum(WORKFLOW_STATUSES).default('DRAFT'),
  sandboxProfileId: z.string().trim().max(120).nullable().optional(),
  steps: z.array(workflowStepInputSchema).min(1).max(50),
});
export type WorkflowInput = z.infer<typeof workflowInputSchema>;

export const workflowValidateDraftSchema = z.object({
  steps: z.array(workflowStepInputSchema).min(1).max(50),
});
export type WorkflowValidateDraftInput = z.infer<typeof workflowValidateDraftSchema>;

export const taskInputSchema = z.object({
  title: requiredText(200),
  description: text(30_000).default(''),
  scenario: text(80).default(''),
  workflowId: z.string().min(1).optional(),
});
export type TaskInput = z.infer<typeof taskInputSchema>;

export const matchInputSchema = z.object({
  text: z.string().trim().min(1).max(30_000),
  scenario: z.string().trim().max(80).optional(),
});
export type MatchInput = z.infer<typeof matchInputSchema>;

export const approvalInputSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  comment: text(2000).default(''),
});
export type ApprovalInput = z.infer<typeof approvalInputSchema>;

export const taskListQuerySchema = z.object({
  status: z.string().trim().max(40).optional(),
  q: z.string().trim().max(200).optional(),
});
export type TaskListQuery = z.infer<typeof taskListQuerySchema>;

export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);

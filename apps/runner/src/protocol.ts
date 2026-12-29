import { z } from 'zod';

export const driverSchema = z.enum(['bwrap', 'mock']);

const resourcesSchema = z.object({
  cpu: z.number().int().min(1).max(64),
  memoryMb: z.number().int().min(64).max(262_144),
  pids: z.number().int().min(16).max(16_384),
  diskMb: z.number().int().min(64).max(1_048_576),
  tmpfsMb: z.number().int().min(16).max(65_536),
});

const networkSchema = z.object({
  mode: z.enum(['none', 'llm-proxy', 'proxy']),
  allowlist: z.array(z.string().max(253)).max(50),
});

const toolsSchema = z.object({
  exec: z.object({
    allow: z.array(z.string().max(80)).max(50),
    deny: z.array(z.string().max(80)).max(50),
    timeoutSeconds: z.number().int().min(1).max(3600),
    maxOutputBytes: z.number().int().min(1024).max(10_485_760),
  }),
  fs: z.object({
    read: z.array(z.string().max(500)).max(50),
    write: z.array(z.string().max(500)).max(50),
  }),
  maxToolCalls: z.number().int().min(1).max(500),
});

const mountSchema = z.object({
  source: z.string().min(1).max(500),
  target: z.string().min(1).max(500),
  mode: z.enum(['ro', 'rw']),
});

export const sandboxSpecSchema = z.object({
  rootfsRef: z.string().min(1).max(500),
  resources: resourcesSchema,
  network: networkSchema,
  tools: toolsSchema,
  mounts: z.array(mountSchema).max(20).default([]),
  ttlSeconds: z.number().int().min(60).max(86_400),
  env: z.array(z.string().max(500)).max(50).default([]),
});
export type SandboxSpec = z.infer<typeof sandboxSpecSchema>;

export const createSandboxSchema = z.object({
  sandboxId: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9_-]+$/, 'sandboxId 只能包含字母、数字、下划线和连字符'),
  runId: z.string().min(1).max(80),
  taskId: z.string().min(1).max(80),
  spec: sandboxSpecSchema,
  llmGatewayUrl: z
    .string()
    .trim()
    .max(2000)
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.username === '' &&
          parsed.password === '' &&
          parsed.hash === ''
        );
      } catch {
        return false;
      }
    }, 'llmGatewayUrl 必须是合法的 http(s) 地址且不能包含凭据或锚点'),
  sandboxToken: z.string().min(16).max(500),
});
export type CreateSandboxInput = z.infer<typeof createSandboxSchema>;

export const execSchema = z.object({
  jobId: z.string().min(1).max(120),
  stepKey: z.string().min(1).max(120),
  stepName: z.string().max(200),
  agentName: z.string().max(200),
  systemPrompt: z.string().max(1_500_000).default(''),
  userPrompt: z.string().min(1).max(1_500_000),
  model: z.object({
    modelId: z.string().min(1).max(200),
    maxTokens: z.number().int().min(1).max(65536),
  }),
  timeoutSeconds: z.number().int().min(1).max(3600),
});
export type ExecInput = z.infer<typeof execSchema>;

export interface CreateSandboxResult {
  sandboxId: string;
  workspaceRef: string;
  rootfsRef: string;
  driver: 'bwrap' | 'mock';
  expiresAt: string;
}

export interface ExecResult {
  exitCode: number;
  output: string;
  inputTokens: number | null;
  outputTokens: number | null;
  model: string;
}

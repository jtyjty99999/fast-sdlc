import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SnapshotAgent, WorkflowSnapshot } from '@autosdd/shared';
import type { AppConfig } from '../../config';
import type { ModelRepository, ModelRuntime } from '../models/repository';
import type { RunRepository } from '../tasks/run-repository';
import type { SandboxRepository } from './repository';
import { hashSandboxToken } from './tokens';
import { createExecutorForModel } from '../../execution/executors/factory';
import { AppError } from '../../http/errors';
import { parseBody } from '../../http/respond';

const BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_LLM_CALLS_PER_JOB = 10;

const llmRequestSchema = z.object({
  jobId: z.string().trim().min(1).max(120),
  stepKey: z.string().trim().min(1).max(120),
  systemPrompt: z.string().max(1_500_000).default(''),
  userPrompt: z.string().min(1).max(1_500_000),
});
type LlmRequest = z.infer<typeof llmRequestSchema>;

export interface SandboxGatewayDeps {
  sandboxes: SandboxRepository;
  models: ModelRepository;
  runs: RunRepository;
  config: AppConfig;
}

interface GatewayGuardState {
  inFlightJobs: Set<string>;
  jobCallCounts: Map<string, number>;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2) return undefined;
  const [scheme, value] = parts;
  if (scheme?.toLowerCase() !== 'bearer' || !value) return undefined;
  return value;
}

function writeLine(reply: FastifyReply, payload: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  reply.raw.write(`${JSON.stringify(payload)}\n`);
}

function resolveModel(
  models: ModelRepository,
  agent: SnapshotAgent,
): ModelRuntime {
  const model = agent.modelId ? models.findById(agent.modelId) : models.findDefault();
  if (!model) {
    throw new AppError(409, 'MODEL_NOT_FOUND', '沙箱步骤关联的模型不存在');
  }
  if (model.status !== 'ACTIVE') {
    throw new AppError(409, 'MODEL_DISABLED', `模型「${model.name}」已停用`);
  }
  return model;
}

function resolveStep(snapshot: WorkflowSnapshot, stepKey: string) {
  const step = snapshot.steps.find((candidate) => candidate.stepKey === stepKey);
  const agent = step ? snapshot.agents[step.agentId] : undefined;
  if (!step || !agent) {
    throw new AppError(409, 'SANDBOX_STEP_MISMATCH', '沙箱作业与执行快照不匹配');
  }
  return { step, agent };
}

async function handleLlm(
  deps: SandboxGatewayDeps,
  guard: GatewayGuardState,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = bearerToken(request);
  if (!token) {
    throw new AppError(401, 'SANDBOX_UNAUTHORIZED', '缺少沙箱令牌');
  }
  const auth = deps.sandboxes.findSandboxAuthByTokenHash(hashSandboxToken(token));
  if (!auth) {
    throw new AppError(401, 'SANDBOX_UNAUTHORIZED', '沙箱令牌无效');
  }
  const now = Date.now();
  if (
    new Date(auth.tokenExpiresAt).getTime() <= now ||
    (auth.expiresAt !== null && new Date(auth.expiresAt).getTime() <= now)
  ) {
    throw new AppError(401, 'SANDBOX_TOKEN_EXPIRED', '沙箱令牌已过期');
  }
  if (auth.status !== 'RUNNING') {
    throw new AppError(409, 'SANDBOX_NOT_ACTIVE', '沙箱当前不在运行中，拒绝访问模型网关');
  }

  const input = parseBody<LlmRequest>(llmRequestSchema, request.body);
  const job = deps.sandboxes.findJob(input.jobId);
  if (
    !job ||
    job.sandboxId !== auth.id ||
    job.status !== 'RUNNING' ||
    job.stepKey !== input.stepKey
  ) {
    throw new AppError(403, 'SANDBOX_JOB_FORBIDDEN', '沙箱作业无效或已结束');
  }

  if (guard.inFlightJobs.has(job.id)) {
    throw new AppError(429, 'SANDBOX_LLM_BUSY', '同一沙箱作业不允许并发调用模型网关');
  }
  const callsSoFar = guard.jobCallCounts.get(job.id) ?? 0;
  if (callsSoFar >= MAX_LLM_CALLS_PER_JOB) {
    throw new AppError(429, 'SANDBOX_LLM_QUOTA_EXCEEDED', '沙箱作业调用模型次数已达上限');
  }

  const snapshot = deps.runs.findRunSnapshot(auth.runId);
  if (!snapshot) {
    throw new AppError(409, 'SANDBOX_SNAPSHOT_MISSING', '执行快照缺失');
  }
  const { step, agent } = resolveStep(snapshot, input.stepKey);
  const model = resolveModel(deps.models, agent);
  const executor = createExecutorForModel(model, deps.config);

  guard.inFlightJobs.add(job.id);
  guard.jobCallCounts.set(job.id, callsSoFar + 1);
  if (guard.jobCallCounts.size > 1000) {
    const oldestKey = guard.jobCallCounts.keys().next().value;
    if (oldestKey) guard.jobCallCounts.delete(oldestKey);
  }

  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  });

  const controller = new AbortController();
  const abort = (): void => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  reply.raw.on('close', abort);
  reply.raw.on('error', abort);

  try {
    const result = await executor.run(
      {
        agentId: agent.id,
        agentName: agent.name,
        role: agent.role,
        model: model.modelId,
        stepName: step.name,
        taskTitle: snapshot.workflow.name,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
      },
      (event) => writeLine(reply, { type: 'delta', text: event.text }),
      controller.signal,
    );
    writeLine(reply, {
      type: 'done',
      output: result.outputMd,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    });
  } catch (error) {
    if (!controller.signal.aborted) {
      writeLine(reply, {
        type: 'error',
        message: error instanceof Error ? error.message : '模型执行失败',
      });
    }
  } finally {
    guard.inFlightJobs.delete(job.id);
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
  }
}

export async function registerSandboxGateway(
  app: FastifyInstance,
  deps: SandboxGatewayDeps,
): Promise<void> {
  const guard: GatewayGuardState = {
    inFlightJobs: new Set(),
    jobCallCounts: new Map(),
  };
  app.post(
    '/internal/sandbox/llm',
    { bodyLimit: BODY_LIMIT_BYTES },
    async (request, reply) => handleLlm(deps, guard, request, reply),
  );
}

import type {
  MatchCandidate,
  MatchInput,
  Workflow,
  WorkflowInput,
  WorkflowSummary,
  WorkflowValidationResult,
} from '@autosdd/shared';
import type { AgentRepository } from '../agents/repository';
import type { SandboxRepository } from '../sandboxes/repository';
import type {
  ResolvedWorkflowStep,
  WorkflowRepository,
  WorkflowSaveInput,
} from './repository';
import { badRequest, conflict, notFound } from '../../http/errors';
import { validateWorkflowSteps } from './validator';
import { matchWorkflows } from './matcher';

export function resolveSteps(
  steps: WorkflowInput['steps'],
): ResolvedWorkflowStep[] {
  return steps.map((step, index) => ({
    stepKey: step.stepKey ?? `step_${index + 1}`,
    name: step.name,
    agentId: step.agentId,
    instructionMd: step.instructionMd ?? '',
    dependsOn: [...new Set(step.dependsOn ?? [])],
    orderIndex: step.orderIndex ?? index,
    gateMode: step.gateMode ?? 'NONE',
    timeoutSeconds: step.timeoutSeconds ?? 300,
  }));
}

export class WorkflowService {
  constructor(
    private readonly workflows: WorkflowRepository,
    private readonly agents: AgentRepository,
    private readonly sandboxes: SandboxRepository,
  ) {}

  list(): WorkflowSummary[] {
    return this.workflows.list();
  }

  get(id: string): Workflow {
    const workflow = this.workflows.findById(id);
    if (!workflow) throw notFound('工作流不存在');
    return workflow;
  }

  create(input: WorkflowInput): Workflow {
    const steps = resolveSteps(input.steps);
    this.assertValid(steps);
    return this.workflows.create(this.toSaveInput(input, steps, null));
  }

  update(id: string, input: WorkflowInput): Workflow {
    const existing = this.get(id);
    const steps = resolveSteps(input.steps);
    this.assertValid(steps);
    const updated = this.workflows.update(
      id,
      this.toSaveInput(input, steps, existing.sandboxProfileId),
    );
    if (!updated) throw notFound('工作流不存在');
    return updated;
  }

  remove(id: string): void {
    this.get(id);
    const taskCount = this.workflows.countTasks(id);
    if (taskCount > 0) {
      throw conflict('WORKFLOW_IN_USE', `该工作流已被 ${taskCount} 个任务引用，无法删除`, {
        taskCount,
      });
    }
    this.workflows.remove(id);
  }

  validate(id: string, draftSteps?: WorkflowInput['steps']): WorkflowValidationResult {
    const workflow = this.get(id);
    const steps = draftSteps ? resolveSteps(draftSteps) : workflow.steps;
    return validateWorkflowSteps(steps, (agentId) => this.agents.findById(agentId));
  }

  validateDraft(draftSteps: WorkflowInput['steps']): WorkflowValidationResult {
    const steps = resolveSteps(draftSteps);
    return validateWorkflowSteps(steps, (agentId) => this.agents.findById(agentId));
  }

  match(input: MatchInput): MatchCandidate[] {
    return matchWorkflows(this.workflows.list(), input);
  }

  private assertValid(steps: readonly ResolvedWorkflowStep[]): void {
    const result = validateWorkflowSteps(steps, (agentId) => this.agents.findById(agentId));
    if (!result.valid) {
      throw badRequest('WORKFLOW_INVALID', '工作流校验未通过', result.issues);
    }
  }

  private toSaveInput(
    input: WorkflowInput,
    steps: ResolvedWorkflowStep[],
    existingProfileId: string | null,
  ): WorkflowSaveInput {
    return {
      name: input.name,
      description: input.description ?? '',
      scenario: input.scenario,
      tags: input.tags ?? [],
      matchKeywords: input.matchKeywords ?? [],
      status: input.status ?? 'DRAFT',
      sandboxProfileId: this.resolveSandboxProfileId(input, existingProfileId),
      steps,
    };
  }

  private resolveSandboxProfileId(
    input: WorkflowInput,
    existingProfileId: string | null,
  ): string | null {
    if (input.sandboxProfileId === undefined) return existingProfileId;
    if (input.sandboxProfileId === null || input.sandboxProfileId === '') return null;

    const profile = this.sandboxes.findProfile(input.sandboxProfileId);
    if (!profile) {
      throw badRequest('SANDBOX_PROFILE_NOT_FOUND', '沙箱配置不存在', {
        sandboxProfileId: input.sandboxProfileId,
      });
    }
    if (profile.status !== 'ACTIVE') {
      throw badRequest('SANDBOX_PROFILE_DISABLED', '沙箱配置已停用，无法绑定工作流', {
        sandboxProfileId: profile.id,
      });
    }
    return profile.id;
  }
}

import {
  validateWorkflowStepsShared,
  type Agent,
  type WorkflowValidationResult,
} from '@autosdd/shared';

export interface WorkflowStepDraft {
  stepKey: string;
  name: string;
  agentId: string;
  instructionMd: string;
  dependsOn: string[];
}

type AgentLookup = (agentId: string) => Agent | undefined;

export function validateWorkflowSteps(
  steps: readonly WorkflowStepDraft[],
  lookupAgent: AgentLookup,
): WorkflowValidationResult {
  return validateWorkflowStepsShared(steps, lookupAgent);
}

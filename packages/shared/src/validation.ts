import type { WorkflowValidationIssue, WorkflowValidationResult } from './types';

interface StandardUrl {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  search: string;
  hash: string;
}

type UrlConstructor = new (input: string) => StandardUrl;

function parseStandardUrl(input: string): StandardUrl | null {
  const ctor = (globalThis as unknown as { URL?: UrlConstructor }).URL;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor(input);
  } catch {
    return null;
  }
}

export interface HttpUrlCheckResult {
  ok: boolean;
  reason?: 'invalid' | 'protocol' | 'credentials' | 'query_or_hash';
}

export function checkHttpUrl(value: string): HttpUrlCheckResult {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return { ok: false, reason: 'invalid' };
  }
  const parsed = parseStandardUrl(trimmed);
  if (!parsed) {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'protocol' };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'credentials' };
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'query_or_hash' };
  }
  return { ok: true };
}

export function isValidHttpUrl(value: string): boolean {
  return checkHttpUrl(value).ok;
}

export function isMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === '169.254.169.254' ||
    lower === '169.254.170.2' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog' ||
    lower === 'fd00:ec2::254'
  ) {
    return true;
  }
  if (lower.startsWith('169.254.')) return true;
  if (lower.startsWith('fe80:')) return true;
  return false;
}

export function isSafeMountTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed === '/') return false;
  if (trimmed.includes('\0') || trimmed.includes('\\')) return false;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => seg !== '.' && seg !== '..');
}

export interface SharedWorkflowStepDraft {
  stepKey: string;
  name: string;
  agentId: string;
  instructionMd: string;
  dependsOn: string[];
}

export interface WorkflowAgentRef {
  id: string;
  name: string;
  status: string;
}

export function findWorkflowCycle(steps: readonly SharedWorkflowStepDraft[]): string[] | null {
  const byKey = new Map(steps.map((step) => [step.stepKey, step]));
  const colors = new Map<string, 1 | 2>();
  const stack: string[] = [];

  const visit = (key: string): string[] | null => {
    if (colors.get(key) === 1) {
      const start = stack.indexOf(key);
      return [...stack.slice(start), key];
    }
    if (colors.get(key) === 2) return null;

    colors.set(key, 1);
    stack.push(key);
    const step = byKey.get(key);
    for (const dep of step?.dependsOn ?? []) {
      if (!byKey.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    colors.set(key, 2);
    return null;
  };

  for (const step of steps) {
    const found = visit(step.stepKey);
    if (found) return found;
  }
  return null;
}

export function validateWorkflowStepsShared(
  steps: readonly SharedWorkflowStepDraft[],
  lookupAgent: (agentId: string) => WorkflowAgentRef | undefined,
): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = [];
  const seen = new Set<string>();

  if (steps.length === 0) {
    issues.push({
      level: 'ERROR',
      code: 'STEPS_EMPTY',
      message: '工作流至少需要一个步骤',
    });
    return { valid: false, issues };
  }

  for (const step of steps) {
    if (seen.has(step.stepKey)) {
      issues.push({
        level: 'ERROR',
        code: 'STEP_KEY_DUPLICATE',
        message: `步骤标识「${step.stepKey}」重复`,
        stepKey: step.stepKey,
      });
    }
    seen.add(step.stepKey);
  }

  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (dep === step.stepKey) {
        issues.push({
          level: 'ERROR',
          code: 'DEP_SELF',
          message: `步骤「${step.name}」不能依赖自身`,
          stepKey: step.stepKey,
        });
      } else if (!seen.has(dep)) {
        issues.push({
          level: 'ERROR',
          code: 'DEP_MISSING',
          message: `步骤「${step.name}」依赖了不存在的步骤「${dep}」`,
          stepKey: step.stepKey,
        });
      }
    }

    const agent = lookupAgent(step.agentId);
    if (!agent) {
      issues.push({
        level: 'ERROR',
        code: 'AGENT_MISSING',
        message: `步骤「${step.name}」绑定的 Agent 不存在`,
        stepKey: step.stepKey,
      });
    } else if (agent.status !== 'ACTIVE') {
      issues.push({
        level: 'ERROR',
        code: 'AGENT_DISABLED',
        message: `步骤「${step.name}」绑定的 Agent「${agent.name}」已停用`,
        stepKey: step.stepKey,
      });
    }

    if (!step.instructionMd.trim()) {
      issues.push({
        level: 'WARNING',
        code: 'INSTRUCTION_EMPTY',
        message: `步骤「${step.name}」没有填写产出要求`,
        stepKey: step.stepKey,
      });
    }
  }

  const cycle = findWorkflowCycle(steps);
  if (cycle) {
    issues.push({
      level: 'ERROR',
      code: 'DEP_CYCLE',
      message: `步骤依赖存在环：${cycle.join(' → ')}`,
      stepKey: cycle[0],
    });
  }

  if (steps.length > 1 && steps.every((step) => step.dependsOn.length === 0)) {
    issues.push({
      level: 'WARNING',
      code: 'NO_DEPENDENCIES',
      message: '所有步骤都没有声明依赖，将按顺序逐个执行',
    });
  }

  return { valid: !issues.some((issue) => issue.level === 'ERROR'), issues };
}

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ExecInput } from './protocol';

export interface JobFile {
  path: string;
  cleanup(): void;
}

export function writeJobFile(rootDir: string, input: ExecInput): JobFile {
  // Absolute path: the runtime reads the job file from its own cwd, which is
  // the sandbox workspace rather than the runner's working directory.
  const jobsDir = join(resolve(rootDir), 'jobs');
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const path = join(jobsDir, `${randomUUID()}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      jobId: input.jobId,
      stepKey: input.stepKey,
      stepName: input.stepName,
      agentName: input.agentName,
      systemPrompt: input.systemPrompt,
      userPrompt: input.userPrompt,
      model: input.model,
      timeoutSeconds: input.timeoutSeconds,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  try {
    chmodSync(path, 0o600);
  } catch {
    // The mode option above already restricts the file on POSIX.
  }
  return {
    path,
    cleanup: () => {
      try {
        rmSync(path, { force: true });
      } catch {
        // Jobs are also swept when the sandbox is removed.
      }
    },
  };
}

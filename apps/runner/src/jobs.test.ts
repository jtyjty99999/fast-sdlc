import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeJobFile } from './jobs';
import type { ExecInput } from './protocol';

const INPUT: ExecInput = {
  jobId: 'job-1',
  stepKey: 's1',
  stepName: '沙箱步骤',
  agentName: '沙箱验证员',
  systemPrompt: 'system',
  userPrompt: 'user',
  model: { modelId: 'mock', maxTokens: 1024 },
  timeoutSeconds: 60,
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'runner-jobs-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('writeJobFile', () => {
  it('returns an absolute path when the configured root is relative', () => {
    // Arrange: a relative root, as RUNNER_ROOT=./data/runner produces.
    const dir = makeTempDir();
    const relativeRoot = relative(process.cwd(), dir);
    expect(isAbsolute(relativeRoot)).toBe(false);

    // Act
    const job = writeJobFile(relativeRoot, INPUT);
    const contents = JSON.parse(readFileSync(job.path, 'utf8')) as Record<string, unknown>;

    // Assert: the runtime resolves its argument against the sandbox workspace,
    // so a relative path would point at a file that does not exist there.
    expect(isAbsolute(job.path)).toBe(true);
    expect(job.path.startsWith(join(dir, 'jobs'))).toBe(true);
    expect(existsSync(job.path)).toBe(true);
    expect(contents).toMatchObject({
      jobId: 'job-1',
      userPrompt: 'user',
      model: { modelId: 'mock', maxTokens: 1024 },
      timeoutSeconds: 60,
    });

    job.cleanup();
    expect(existsSync(job.path)).toBe(false);
  });
});

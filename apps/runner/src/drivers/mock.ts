import { mkdirSync, rmSync } from 'node:fs';
import type { ExecInput, ExecResult } from '../protocol';
import { writeJobFile } from '../jobs';
import { runAgentProcess, type RuntimeEvent, type SandboxContext, type SandboxDriver } from './types';

interface MockDriverOptions {
  rootDir: string;
  runtimePath: string;
}

/**
 * Development driver. It runs the runtime as a normal child process on the
 * runner host and provides no isolation. Only use it for local development
 * and tests; production hosts must run RUNNER_DRIVER=bwrap.
 */
export class MockDriver implements SandboxDriver {
  readonly kind = 'mock' as const;
  private readonly options: MockDriverOptions;

  constructor(options: MockDriverOptions) {
    this.options = options;
  }

  async create(context: SandboxContext): Promise<void> {
    mkdirSync(context.workspaceDir, { recursive: true, mode: 0o700 });
  }

  async exec(
    context: SandboxContext,
    input: ExecInput,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<ExecResult> {
    if (!context.llm.port) {
      throw new Error('mock 沙箱缺少 LLM 代理端口');
    }
    const job = writeJobFile(this.options.rootDir, input);
    try {
      return await runAgentProcess({
        command: process.execPath,
        args: [this.options.runtimePath, job.path],
        cwd: context.workspaceDir,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: context.workspaceDir,
          JOB_PATH: job.path,
          LLM_HOST: '127.0.0.1',
          LLM_PORT: String(context.llm.port),
        },
        input,
        signal,
        onEvent,
        detached: true,
      });
    } finally {
      job.cleanup();
    }
  }

  async stop(context: SandboxContext): Promise<void> {
    rmSync(context.workspaceDir, { recursive: true, force: true });
    rmSync(context.runDir, { recursive: true, force: true });
  }
}

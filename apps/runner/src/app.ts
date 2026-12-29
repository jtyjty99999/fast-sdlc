import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { ZodType } from 'zod';
import type { RunnerConfig } from './config';
import { BwrapDriver } from './drivers/bwrap';
import { MockDriver } from './drivers/mock';
import type { SandboxDriver } from './drivers/types';
import { RunnerManager, RunnerError } from './manager';
import { createSandboxSchema, execSchema } from './protocol';

const EXEC_BODY_LIMIT = 4 * 1024 * 1024;

function parseOrThrow<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('；');
    throw new RunnerError(400, 'VALIDATION_ERROR', message || '请求不合法');
  }
  return result.data;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function tokenMatches(header: string | undefined, expectedHash: Buffer): boolean {
  if (!header) return false;
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2) return false;
  const [scheme, value] = parts;
  if (scheme?.toLowerCase() !== 'bearer' || !value) return false;
  return timingSafeEqual(sha256(value), expectedHash);
}

function errorBody(code: string, message: string) {
  return { ok: false, error: { code, message } };
}

function createDriver(config: RunnerConfig): SandboxDriver {
  if (config.driver === 'bwrap') {
    return new BwrapDriver({
      bwrapPath: config.bwrapPath,
      runtimePath: config.runtimePath,
      sandboxNode: config.sandboxNode,
      rootfsRoot: config.rootfsRoot,
      allowedMountRoots: config.allowedMountRoots,
    });
  }
  return new MockDriver({
    rootDir: config.rootDir,
    runtimePath: config.runtimePath,
  });
}

function writeEvent(reply: FastifyReply, event: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  reply.raw.write(`${JSON.stringify(event)}\n`);
}

export interface BuildRunnerAppOptions {
  config: RunnerConfig;
  logger?: FastifyServerOptions['logger'];
}

export interface RunnerApp {
  app: FastifyInstance;
  manager: RunnerManager;
}

export async function buildRunnerApp(
  options: BuildRunnerAppOptions,
): Promise<RunnerApp> {
  const { config } = options;
  const expectedTokenHash = sha256(config.token);
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: EXEC_BODY_LIMIT });
  const manager = new RunnerManager({
    config,
    driver: createDriver(config),
    logger: {
      info: (payload, message) => app.log.info(payload, message),
      warn: (payload, message) => app.log.warn(payload, message),
      error: (payload, message) => app.log.error(payload, message),
    },
  });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!tokenMatches(request.headers.authorization, expectedTokenHash)) {
      return reply.status(401).send(errorBody('UNAUTHORIZED', '运行器令牌无效'));
    }
    return undefined;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RunnerError) {
      return reply
        .status(error.statusCode)
        .send(errorBody(error.code, error.message));
    }
    const candidate = error as { statusCode?: number; message?: string };
    if (
      typeof candidate.statusCode === 'number' &&
      candidate.statusCode >= 400 &&
      candidate.statusCode < 500
    ) {
      return reply
        .status(candidate.statusCode)
        .send(errorBody('VALIDATION_ERROR', candidate.message ?? '请求不合法'));
    }
    request.log.error({ message: candidate.message }, 'runner request failed');
    return reply.status(500).send(errorBody('INTERNAL', '运行器内部错误'));
  });

  app.get('/health', async (_request, reply) => {
    return reply.send({ ok: true, ...manager.health() });
  });

  app.post('/v1/sandboxes', async (request, reply) => {
    const input = parseOrThrow(createSandboxSchema, request.body);
    const created = await manager.create(input);
    return reply.status(201).send(created);
  });

  app.post<{ Params: { id: string } }>(
    '/v1/sandboxes/:id/exec',
    async (request, reply) => {
      const input = parseOrThrow(execSchema, request.body);
      const sandboxId = request.params.id;
      manager.assertExecutable(sandboxId);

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
        await manager.exec(sandboxId, input, (event) => writeEvent(reply, event), controller.signal);
      } catch (error) {
        if (!controller.signal.aborted && !reply.raw.writableEnded && !reply.raw.destroyed) {
          const message = error instanceof Error ? error.message : '沙箱作业失败';
          const code = error instanceof RunnerError ? error.code : 'SANDBOX_JOB_FAILED';
          writeEvent(reply, { type: 'error', code, message });
        }
      } finally {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
      }
      return reply;
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/sandboxes/:id',
    async (request, reply) => {
      await manager.stop(request.params.id);
      return reply.send({ ok: true });
    },
  );

  manager.start();
  app.addHook('onClose', async () => {
    await manager.close();
  });

  return { app, manager };
}

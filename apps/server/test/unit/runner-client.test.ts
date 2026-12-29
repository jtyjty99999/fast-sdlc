import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig } from '../../src/config';
import { RunnerClient, type RunnerExecInput, type RunnerTarget } from '../../src/domain/sandboxes/runner-client';

const TOKEN = 'unit-runner-token-0123456789';

type Mode =
  | 'ok'
  | 'bad-health'
  | 'unknown-driver'
  | 'bad-create'
  | 'bad-json'
  | 'plain-error'
  | 'stream-error'
  | 'stream-no-done'
  | 'stream-messy';

const state: { mode: Mode } = { mode: 'ok' };
let app: FastifyInstance;
let client: RunnerClient;
let target: RunnerTarget;

const EXEC_INPUT: RunnerExecInput = {
  jobId: 'job-1',
  stepKey: 'step-1',
  stepName: '步骤',
  agentName: 'Agent',
  systemPrompt: 'system',
  userPrompt: 'user',
  model: { modelId: 'mock', maxTokens: 1024 },
  timeoutSeconds: 5,
};

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      return reply.status(401).send({ error: { message: 'unauthorized' } });
    }
    return undefined;
  });

  app.get('/health', async (_request, reply) => {
    if (state.mode === 'bad-health') return reply.type('application/json').send('null');
    if (state.mode === 'unknown-driver') {
      return reply.send({ ok: true, version: '1.0.0', capacity: 1, driver: 'unknown' });
    }
    return reply.send({ ok: true, version: 7, capacity: 'many', driver: 'mock' });
  });

  app.post('/v1/sandboxes', async (_request, reply) => {
    if (state.mode === 'bad-create') return reply.send({ sandboxId: 'x' });
    if (state.mode === 'bad-json') return reply.type('text/plain').send('oops');
    return reply.status(201).send({
      sandboxId: 'sbx-1',
      workspaceRef: '/tmp/ws',
      rootfsRef: '/srv/rootfs',
      driver: 'bwrap',
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
  });

  app.post<{ Params: { id: string } }>('/v1/sandboxes/:id/exec', async (request, reply) => {
    if (state.mode === 'plain-error') {
      return reply.status(503).type('text/plain').send(`runner exploded with ${TOKEN}`);
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'application/x-ndjson' });
    if (state.mode === 'stream-error') {
      reply.raw.end(
        `${JSON.stringify({ type: 'error', code: 'JOB_BOOM', message: `failed ${TOKEN}` })}\n`,
      );
      return reply;
    }
    if (state.mode === 'stream-no-done') {
      reply.raw.end(`${JSON.stringify({ type: 'delta', text: 'partial' })}\r\n`);
      return reply;
    }
    if (state.mode === 'stream-messy') {
      reply.raw.write('not json\n');
      reply.raw.write(`${JSON.stringify({ type: 'delta' })}\n`);
      reply.raw.write(`${JSON.stringify({ type: 'unknown' })}\n`);
      reply.raw.end(`${JSON.stringify({ type: 'done', output: 42 })}`);
      return reply;
    }
    reply.raw.write(`${JSON.stringify({ type: 'delta', text: 'hello ' })}\n`);
    reply.raw.write(`${JSON.stringify({ type: 'delta', text: 'world' })}\r\n`);
    reply.raw.end(
      `${JSON.stringify({
        type: 'done',
        output: 'hello world',
        inputTokens: 3,
        outputTokens: 4,
        model: 'mock',
      })}\n`,
    );
    return reply;
  });

  app.delete<{ Params: { id: string } }>('/v1/sandboxes/:id', async (_request, reply) =>
    reply.send({ ok: true }),
  );

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  target = { endpoint: `http://127.0.0.1:${port}/`, token: TOKEN };
  client = new RunnerClient({
    ...loadConfig({}),
    sandboxRequestTimeoutSeconds: 2,
  });
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  state.mode = 'ok';
});

describe('RunnerClient health', () => {
  test('normalizes missing or unusual health fields', async () => {
    const health = await client.health(target);
    expect(health).toEqual({
      ok: true,
      version: 'unknown',
      driver: 'mock',
      capacity: 0,
      activeSandboxes: 0,
    });
  });

  test('rejects a non-object health response', async () => {
    state.mode = 'bad-health';
    await expect(client.health(target)).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
  });

  test('rejects an unknown driver in health response', async () => {
    state.mode = 'unknown-driver';
    await expect(client.health(target)).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
  });
});

describe('RunnerClient createSandbox', () => {
  test('normalizes the create response', async () => {
    const created = await client.createSandbox(target, {
      sandboxId: 'sbx-1',
      runId: 'run-1',
      taskId: 'task-1',
      spec: {
        rootfsRef: '/srv/rootfs',
        resources: { cpu: 2, memoryMb: 2048, pids: 256, diskMb: 4096, tmpfsMb: 256 },
        network: { mode: 'none', allowlist: [] },
        tools: {
          exec: { allow: [], deny: [], timeoutSeconds: 60, maxOutputBytes: 1024 },
          fs: { read: [], write: [] },
          maxToolCalls: 10,
        },
        ttlSeconds: 600,
        env: [],
      },
      llmGatewayUrl: 'http://127.0.0.1/internal/sandbox/llm',
      sandboxToken: 'token',
    });
    expect(created).toMatchObject({ workspaceRef: '/tmp/ws', driver: 'bwrap' });
  });

  test('rejects an incomplete create response', async () => {
    state.mode = 'bad-create';
    await expect(
      client.createSandbox(target, {
        sandboxId: 'sbx-1',
        runId: 'run-1',
        taskId: 'task-1',
        spec: {
          rootfsRef: '/srv/rootfs',
          resources: { cpu: 2, memoryMb: 2048, pids: 256, diskMb: 4096, tmpfsMb: 256 },
          network: { mode: 'none', allowlist: [] },
          tools: {
            exec: { allow: [], deny: [], timeoutSeconds: 60, maxOutputBytes: 1024 },
            fs: { read: [], write: [] },
            maxToolCalls: 10,
          },
          ttlSeconds: 600,
          env: [],
        },
        llmGatewayUrl: 'http://127.0.0.1/internal/sandbox/llm',
        sandboxToken: 'token',
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
  });

  test('rejects a non-JSON response', async () => {
    state.mode = 'bad-json';
    await expect(
      client.createSandbox(target, {
        sandboxId: 'sbx-1',
        runId: 'run-1',
        taskId: 'task-1',
        spec: {
          rootfsRef: '/srv/rootfs',
          resources: { cpu: 2, memoryMb: 2048, pids: 256, diskMb: 4096, tmpfsMb: 256 },
          network: { mode: 'none', allowlist: [] },
          tools: {
            exec: { allow: [], deny: [], timeoutSeconds: 60, maxOutputBytes: 1024 },
            fs: { read: [], write: [] },
            maxToolCalls: 10,
          },
          ttlSeconds: 600,
          env: [],
        },
        llmGatewayUrl: 'http://127.0.0.1/internal/sandbox/llm',
        sandboxToken: 'token',
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
  });
});

describe('RunnerClient exec', () => {
  test('relays delta events and returns the done payload', async () => {
    const events: string[] = [];
    const done = await client.exec(target, 'sbx/1', EXEC_INPUT, new AbortController().signal, (event) => {
      events.push(event.type);
    });
    expect(events).toEqual(['delta', 'delta', 'done']);
    expect(done).toMatchObject({ output: 'hello world', inputTokens: 3, outputTokens: 4 });
  });

  test('throws a sanitized error event', async () => {
    state.mode = 'stream-error';
    await expect(
      client.exec(target, 'sbx-1', EXEC_INPUT, new AbortController().signal, () => undefined),
    ).rejects.toMatchObject({
      code: 'JOB_BOOM',
      message: 'failed [redacted]',
    });
  });

  test('fails when the stream ends without a done event', async () => {
    state.mode = 'stream-no-done';
    await expect(
      client.exec(target, 'sbx-1', EXEC_INPUT, new AbortController().signal, () => undefined),
    ).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
  });

  test('ignores malformed lines and uses model fallbacks', async () => {
    state.mode = 'stream-messy';
    const done = await client.exec(
      target,
      'sbx-1',
      EXEC_INPUT,
      new AbortController().signal,
      () => undefined,
    );
    expect(done).toMatchObject({ output: '', model: 'mock', inputTokens: null });
  });

  test('unwraps plain-text runner errors without leaking the token', async () => {
    state.mode = 'plain-error';
    const error = await client
      .exec(target, 'sbx-1', EXEC_INPUT, new AbortController().signal, () => undefined)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
    expect((error as Error).message).toContain('runner exploded with [redacted]');
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe('RunnerClient stopSandbox', () => {
  test('accepts a successful stop', async () => {
    await expect(client.stopSandbox(target, 'sbx-1')).resolves.toBeUndefined();
  });

  test('treats 404 as already stopped', async () => {
    const missing = Fastify({ logger: false });
    missing.delete('/v1/sandboxes/:id', async (_request, reply) => reply.status(404).send({}));
    await missing.listen({ host: '127.0.0.1', port: 0 });
    const address = missing.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        client.stopSandbox({ endpoint: `http://127.0.0.1:${port}`, token: TOKEN }, 'sbx-1'),
      ).resolves.toBeUndefined();
    } finally {
      await missing.close();
    }
  });

  test('fails on a runner error', async () => {
    const failing = Fastify({ logger: false });
    failing.delete('/v1/sandboxes/:id', async (_request, reply) => reply.status(500).send({}));
    await failing.listen({ host: '127.0.0.1', port: 0 });
    const address = failing.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        client.stopSandbox({ endpoint: `http://127.0.0.1:${port}`, token: TOKEN }, 'sbx-1'),
      ).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_ERROR' });
    } finally {
      await failing.close();
    }
  });
});

describe('RunnerClient connectivity', () => {
  test('reports an unavailable runner with a sanitized message', async () => {
    const failing = Fastify({ logger: false });
    await failing.listen({ host: '127.0.0.1', port: 0 });
    const address = failing.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await failing.close();
    await expect(
      client.health({ endpoint: `http://127.0.0.1:${port}`, token: TOKEN }),
    ).rejects.toMatchObject({ code: 'SANDBOX_RUNNER_UNAVAILABLE' });
  });
});

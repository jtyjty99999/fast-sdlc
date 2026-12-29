import { createServer } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type {
  RunDetail,
  RunEvent,
  Sandbox,
  SandboxDetail,
  SandboxHost,
  SandboxHostCheckResult,
  SandboxHostCreated,
  SandboxProfile,
  TaskDetail,
} from '@autosdd/shared';
import {
  api,
  createAgent,
  createTask,
  createTestApp,
  createWorkflow,
  okData,
  waitForTaskStatus,
} from '../helpers';

const RUNNER_TOKEN = 'test-runner-token-0123456789';
const PROFILE_ID = 'sbp_default_node22';

interface FakeRunner {
  app: FastifyInstance;
  endpoint: string;
  requests: Array<{ method: string; url: string; authorization: string | undefined }>;
  sandboxes: Map<string, { gatewayUrl: string; token: string }>;
  failExec: boolean;
  failCreate: boolean;
  failStop: boolean;
  holdExec: boolean;
  releaseHeld: () => void;
}

async function startFakeRunner(): Promise<FakeRunner> {
  const app = Fastify({ logger: false });
  const requests: FakeRunner['requests'] = [];
  const sandboxes: FakeRunner['sandboxes'] = new Map();
  const state = { failExec: false, failCreate: false, failStop: false, holdExec: false };
  let releaseSignal: (() => void) | null = null;
  const holdGate = new Promise<void>((resolve) => {
    releaseSignal = resolve;
  });

  app.addHook('onRequest', async (request, reply) => {
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
    });
    if (request.headers.authorization !== `Bearer ${RUNNER_TOKEN}`) {
      return reply.status(401).send({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } });
    }
    return undefined;
  });

  app.get('/health', async () => ({
    ok: true,
    version: 'test-1.0.0',
    driver: 'mock',
    capacity: 4,
    activeSandboxes: sandboxes.size,
  }));

  app.post('/v1/sandboxes', async (request, reply) => {
    if (state.failCreate) {
      return reply.status(500).send({ ok: false, error: { code: 'BOOM', message: '模拟创建失败' } });
    }
    const body = request.body as {
      sandboxId: string;
      spec: { rootfsRef: string };
      llmGatewayUrl: string;
      sandboxToken: string;
    };
    sandboxes.set(body.sandboxId, {
      gatewayUrl: body.llmGatewayUrl,
      token: body.sandboxToken,
    });
    return reply.status(201).send({
      sandboxId: body.sandboxId,
      workspaceRef: `/tmp/fake-${body.sandboxId}`,
      rootfsRef: body.spec.rootfsRef,
      driver: 'mock',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
  });

  app.post<{ Params: { id: string } }>('/v1/sandboxes/:id/exec', async (request, reply) => {
    const sandbox = sandboxes.get(request.params.id);
    const body = request.body as {
      jobId: string;
      stepKey: string;
      systemPrompt: string;
      userPrompt: string;
    };
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
    });

    if (!sandbox) {
      reply.raw.end(`${JSON.stringify({ type: 'error', message: 'missing sandbox' })}\n`);
      return reply;
    }
    if (state.failExec) {
      reply.raw.end(`${JSON.stringify({ type: 'error', message: '模拟作业失败' })}\n`);
      return reply;
    }
    if (state.holdExec) {
      await holdGate;
    }

    const upstream = await fetch(sandbox.gatewayUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sandbox.token}`,
      },
      body: JSON.stringify({
        jobId: body.jobId,
        stepKey: body.stepKey,
        systemPrompt: body.systemPrompt,
        userPrompt: body.userPrompt,
      }),
    });
    if (!upstream.ok || !upstream.body) {
      reply.raw.end(
        `${JSON.stringify({ type: 'error', message: `gateway ${upstream.status}` })}\n`,
      );
      return reply;
    }
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      reply.raw.write(Buffer.from(value));
    }
    reader.releaseLock();
    reply.raw.end();
    return reply;
  });

  app.delete<{ Params: { id: string } }>('/v1/sandboxes/:id', async (request, reply) => {
    if (state.failStop) {
      return reply.status(500).send({ ok: false, error: { code: 'BOOM', message: '模拟停止失败' } });
    }
    sandboxes.delete(request.params.id);
    return reply.send({ ok: true });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    app,
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    sandboxes,
    get failExec() {
      return state.failExec;
    },
    set failExec(value: boolean) {
      state.failExec = value;
    },
    get failCreate() {
      return state.failCreate;
    },
    set failCreate(value: boolean) {
      state.failCreate = value;
    },
    get failStop() {
      return state.failStop;
    },
    set failStop(value: boolean) {
      state.failStop = value;
    },
    get holdExec() {
      return state.holdExec;
    },
    set holdExec(value: boolean) {
      state.holdExec = value;
    },
    releaseHeld: () => releaseSignal?.(),
  };
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface Harness {
  app: FastifyInstance;
  runner: FakeRunner;
}

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const runner = await startFakeRunner();
  const port = await reservePort();
  const app = await createTestApp({
    sandboxGatewayUrl: `http://127.0.0.1:${port}`,
    sandboxRequestTimeoutSeconds: 10,
  });
  await app.listen({ host: '127.0.0.1', port });
  const harness = { app, runner };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (!harness) continue;
    await harness.app.close();
    await harness.runner.app.close();
  }
});

async function registerHost(harness: Harness): Promise<SandboxHostCreated> {
  const created = okData<SandboxHostCreated>(
    await api(harness.app, {
      method: 'POST',
      url: '/api/sandbox-hosts',
      payload: {
        name: 'runner-test',
        endpoint: harness.runner.endpoint,
        token: RUNNER_TOKEN,
        capacity: 4,
      },
    }),
  );
  await api(harness.app, {
    method: 'POST',
    url: `/api/sandbox-hosts/${created.host.id}/check`,
  });
  return created;
}

async function createSandboxWorkflow(app: FastifyInstance): Promise<string> {
  const agentId = await createAgent(app);
  return createWorkflow(
    app,
    agentId,
    [{ stepKey: 'step-1', name: '沙箱步骤', agentId }],
    { sandboxProfileId: PROFILE_ID },
  );
}

async function startTask(app: FastifyInstance, taskId: string): Promise<void> {
  const result = await api(app, { method: 'POST', url: `/api/tasks/${taskId}/run` });
  if (result.status !== 200) {
    throw new Error(`failed to start task: ${JSON.stringify(result.body)}`);
  }
}

describe('sandbox management API', () => {
  test('ships the default Node 22 profile', async () => {
    const { app } = await setup();
    const profiles = okData<SandboxProfile[]>(
      await api(app, { method: 'GET', url: '/api/sandbox-profiles' }),
    );
    expect(profiles.map((profile) => profile.id)).toContain(PROFILE_ID);
    expect(profiles[0]?.network.mode).toBe('llm-proxy');
  });

  test('creates a profile with defaults and rejects duplicate names', async () => {
    const { app } = await setup();
    const created = okData<SandboxProfile>(
      await api(app, {
        method: 'POST',
        url: '/api/sandbox-profiles',
        payload: { name: '测试沙箱', rootfsRef: '/srv/rootfs/test' },
      }),
    );
    expect(created.resources).toMatchObject({ cpu: 2, memoryMb: 2048 });
    expect(created.status).toBe('ACTIVE');

    const duplicate = await api(app, {
      method: 'POST',
      url: '/api/sandbox-profiles',
      payload: { name: '测试沙箱', rootfsRef: '/srv/rootfs/test' },
    });
    expect(duplicate.status).toBe(409);
  });

  test('protects profiles referenced by a workflow', async () => {
    const { app } = await setup();
    const agentId = await createAgent(app, '设计工程师');
    await createWorkflow(
      app,
      agentId,
      [{ stepKey: 'step-1', name: '步骤', agentId }],
      { sandboxProfileId: PROFILE_ID },
    );

    const result = await api(app, {
      method: 'DELETE',
      url: `/api/sandbox-profiles/${PROFILE_ID}`,
    });
    expect(result.status).toBe(409);
  });

  test('registers hosts without ever returning the stored token', async () => {
    const harness = await setup();
    const created = await registerHost(harness);
    expect(created.token).toBe(RUNNER_TOKEN);
    expect(created.host.hasToken).toBe(true);

    const raw = await harness.app.inject({ method: 'GET', url: '/api/sandbox-hosts' });
    expect(raw.body).not.toContain(RUNNER_TOKEN);
    const hosts = raw.json().data as SandboxHost[];
    expect(hosts[0]).toMatchObject({ name: 'runner-test', hasToken: true, status: 'ONLINE' });
  });

  test('checks a host against the runner and records ONLINE status', async () => {
    const harness = await setup();
    const created = await registerHost(harness);
    const result = okData<SandboxHostCheckResult>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandbox-hosts/${created.host.id}/check`,
      }),
    );
    expect(result).toMatchObject({ ok: true, driver: 'mock', version: 'test-1.0.0' });
    const host = okData<SandboxHost>(
      await api(harness.app, { method: 'GET', url: `/api/sandbox-hosts/${created.host.id}` }),
    );
    expect(host.status).toBe('ONLINE');
  });

  test('rejects workflow binding to an unknown profile', async () => {
    const { app } = await setup();
    const agentId = await createAgent(app);
    const result = await api(app, {
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name: '非法沙箱',
        description: '',
        scenario: '测试',
        tags: [],
        matchKeywords: [],
        status: 'ENABLED',
        sandboxProfileId: 'sbp_missing',
        steps: [
          {
            stepKey: 'step-1',
            name: '步骤',
            agentId,
            instructionMd: '',
            dependsOn: [],
            orderIndex: 0,
          },
        ],
      },
    });
    expect(result.status).toBe(400);
  });
});

describe('sandbox execution lifecycle', () => {
  test('runs a workflow step through the runner and LLM gateway', async () => {
    const harness = await setup();
    await registerHost(harness);
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const task = await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
    expect(task.task.status).toBe('SUCCEEDED');

    const detail = okData<TaskDetail>(
      await api(harness.app, { method: 'GET', url: `/api/tasks/${taskId}` }),
    );
    const runId = detail.run?.id ?? '';
    expect(detail.run?.steps[0]?.status).toBe('SUCCEEDED');
    expect(detail.run?.steps[0]?.outputMd?.length ?? 0).toBeGreaterThan(0);

    // Stopping happens right after the run finishes, so wait for the final state.
    const stopped = await waitForSandbox(harness.app, (sandbox) => sandbox.status === 'STOPPED');
    const sandboxes = okData<Sandbox[]>(
      await api(harness.app, { method: 'GET', url: `/api/sandboxes${`?runId=${runId}`}` }),
    );
    expect(sandboxes).toHaveLength(1);
    expect(stopped.status).toBe('STOPPED');
    expect(stopped.jobCount).toBe(1);
    expect(stopped.workspaceRef).toBe(`/tmp/fake-${stopped.id}`);

    const sandbox = okData<SandboxDetail>(
      await api(harness.app, { method: 'GET', url: `/api/sandboxes/${stopped.id}` }),
    );
    expect(sandbox.jobs[0]?.status).toBe('SUCCEEDED');

    const events = okData<RunEvent[]>(
      await api(harness.app, { method: 'GET', url: `/api/runs/${runId}/events` }),
    );
    const types = events.map((event) => event.type);
    expect(types).toContain('SANDBOX_ALLOCATING');
    expect(types).toContain('SANDBOX_READY');
    expect(types).toContain('SANDBOX_STOPPING');
    expect(types).toContain('SANDBOX_STOPPED');

    expect(harness.runner.requests.every((request) => request.authorization === `Bearer ${RUNNER_TOKEN}`)).toBe(true);
    expect(harness.runner.requests.some((request) => request.method === 'DELETE')).toBe(true);

    const raw = await harness.app.inject({ method: 'GET', url: `/api/sandboxes/${sandboxes[0]?.id}` });
    expect(raw.body).not.toContain('token_hash');
  });

  test('fails the run without host fallback when the runner job fails', async () => {
    const harness = await setup();
    await registerHost(harness);
    harness.runner.failExec = true;
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const task = await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
    expect(task.task.status).toBe('FAILED');
    expect(task.run?.error).toContain('模拟作业失败');

    const stopped = await waitForSandbox(harness.app, (sandbox) => sandbox.status === 'STOPPED');
    expect(stopped.status).toBe('STOPPED');
  });

  test('fails clearly when workflow has a sandbox profile but no host is available', async () => {
    const { app } = await setup();
    const workflowId = await createSandboxWorkflow(app);
    const taskId = await createTask(app, workflowId);
    await startTask(app, taskId);
    const task = await waitForTaskStatus(app, taskId, ['FAILED', 'SUCCEEDED']);
    expect(task.run?.error).toContain('没有可用的沙箱主机');
    const sandboxes = okData<Sandbox[]>(
      await api(app, { method: 'GET', url: '/api/sandboxes' }),
    );
    expect(sandboxes).toHaveLength(0);
  });
});

async function waitForSandbox(
  app: FastifyInstance,
  predicate: (sandbox: Sandbox) => boolean,
  timeoutMs = 5000,
): Promise<Sandbox> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sandboxes = okData<Sandbox[]>(await api(app, { method: 'GET', url: '/api/sandboxes' }));
    const match = sandboxes.find(predicate);
    if (match) return match;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for sandbox, got ${JSON.stringify(sandboxes.map((s) => s.status))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('sandbox profile management', () => {
  test('updates and deletes an unreferenced profile', async () => {
    const { app } = await setup();
    const created = okData<SandboxProfile>(
      await api(app, {
        method: 'POST',
        url: '/api/sandbox-profiles',
        payload: { name: '临时沙箱', rootfsRef: '/srv/rootfs/tmp' },
      }),
    );

    const updated = okData<SandboxProfile>(
      await api(app, {
        method: 'PUT',
        url: `/api/sandbox-profiles/${created.id}`,
        payload: {
          name: '临时沙箱-升级',
          rootfsRef: '/srv/rootfs/tmp2',
          resources: { cpu: 4, memoryMb: 8192 },
          ttlSeconds: 900,
        },
      }),
    );
    expect(updated.name).toBe('临时沙箱-升级');
    expect(updated.rootfsRef).toBe('/srv/rootfs/tmp2');
    expect(updated.resources).toMatchObject({ cpu: 4, memoryMb: 8192, pids: 256 });
    expect(updated.ttlSeconds).toBe(900);

    const removed = await api(app, {
      method: 'DELETE',
      url: `/api/sandbox-profiles/${created.id}`,
    });
    expect(removed.status).toBe(200);

    const missing = await api(app, {
      method: 'GET',
      url: `/api/sandbox-profiles/${created.id}`,
    });
    expect(missing.status).toBe(404);
  });

  test('rejects renaming a profile to an existing name', async () => {
    const { app } = await setup();
    const first = okData<SandboxProfile>(
      await api(app, {
        method: 'POST',
        url: '/api/sandbox-profiles',
        payload: { name: '沙箱 A', rootfsRef: '/srv/a' },
      }),
    );
    const second = okData<SandboxProfile>(
      await api(app, {
        method: 'POST',
        url: '/api/sandbox-profiles',
        payload: { name: '沙箱 B', rootfsRef: '/srv/b' },
      }),
    );

    const duplicate = await api(app, {
      method: 'PUT',
      url: `/api/sandbox-profiles/${second.id}`,
      payload: { name: first.name, rootfsRef: '/srv/b' },
    });
    expect(duplicate.status).toBe(409);

    const unknown = await api(app, {
      method: 'PUT',
      url: '/api/sandbox-profiles/sbp_missing',
      payload: { name: '不存在', rootfsRef: '/srv/none' },
    });
    expect(unknown.status).toBe(404);
  });
});

describe('sandbox host management', () => {
  test('updates a host, drains it, and deletes it', async () => {
    const harness = await setup();
    const created = await registerHost(harness);

    const updated = okData<SandboxHost>(
      await api(harness.app, {
        method: 'PUT',
        url: `/api/sandbox-hosts/${created.host.id}`,
        payload: {
          name: 'runner-renamed',
          endpoint: harness.runner.endpoint,
          capacity: 8,
          labels: { zone: 'local' },
        },
      }),
    );
    expect(updated).toMatchObject({ name: 'runner-renamed', capacity: 8 });
    expect(updated.labels).toEqual({ zone: 'local' });

    const drained = okData<SandboxHost>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandbox-hosts/${created.host.id}/status`,
        payload: { status: 'DRAINING' },
      }),
    );
    expect(drained.status).toBe('DRAINING');

    const duplicate = await api(harness.app, {
      method: 'POST',
      url: '/api/sandbox-hosts',
      payload: {
        name: 'runner-renamed',
        endpoint: harness.runner.endpoint,
        token: RUNNER_TOKEN,
        capacity: 1,
      },
    });
    expect(duplicate.status).toBe(409);

    const removed = await api(harness.app, {
      method: 'DELETE',
      url: `/api/sandbox-hosts/${created.host.id}`,
    });
    expect(removed.status).toBe(200);

    const missing = await api(harness.app, {
      method: 'GET',
      url: `/api/sandbox-hosts/${created.host.id}`,
    });
    expect(missing.status).toBe(404);
  });

  test('marks a host OFFLINE when the health check fails', async () => {
    const harness = await setup();
    const created = okData<SandboxHostCreated>(
      await api(harness.app, {
        method: 'POST',
        url: '/api/sandbox-hosts',
        payload: {
          name: 'runner-bad-token',
          endpoint: harness.runner.endpoint,
          token: 'wrong-runner-token-123456',
          capacity: 2,
        },
      }),
    );

    const check = okData<SandboxHostCheckResult>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandbox-hosts/${created.host.id}/check`,
      }),
    );
    expect(check.ok).toBe(false);
    expect(check.error).toContain('401');

    const host = okData<SandboxHost>(
      await api(harness.app, {
        method: 'GET',
        url: `/api/sandbox-hosts/${created.host.id}`,
      }),
    );
    expect(host.status).toBe('OFFLINE');
  });
});

describe('sandbox instance management', () => {
  test('refuses to delete an active sandbox and stops it on request', async () => {
    const harness = await setup();
    await registerHost(harness);
    harness.runner.holdExec = true;
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const active = await waitForSandbox(harness.app, (sandbox) => sandbox.status === 'RUNNING');
    expect(active.jobCount).toBe(1);

    const conflictDelete = await api(harness.app, {
      method: 'DELETE',
      url: `/api/sandboxes/${active.id}`,
    });
    expect(conflictDelete.status).toBe(409);

    const stopped = okData<SandboxDetail>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandboxes/${active.id}/stop`,
      }),
    );
    expect(stopped.status).toBe('STOPPED');
    expect(stopped.jobs[0]?.status).toBe('CANCELED');
    expect(
      harness.runner.requests.some(
        (request) => request.method === 'DELETE' && request.url === `/v1/sandboxes/${active.id}`,
      ),
    ).toBe(true);

    const removed = await api(harness.app, {
      method: 'DELETE',
      url: `/api/sandboxes/${active.id}`,
    });
    expect(removed.status).toBe(200);

    harness.runner.releaseHeld();
    await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
  });

  test('returns 404 for unknown sandbox resources', async () => {
    const { app } = await setup();
    expect((await api(app, { method: 'GET', url: '/api/sandboxes/sbx_missing' })).status).toBe(404);
    expect(
      (await api(app, { method: 'POST', url: '/api/sandboxes/sbx_missing/stop' })).status,
    ).toBe(404);
    expect(
      (await api(app, { method: 'DELETE', url: '/api/sandboxes/sbx_missing' })).status,
    ).toBe(404);
  });

  test('marks the sandbox FAILED when the runner cannot provision it', async () => {
    const harness = await setup();
    await registerHost(harness);
    harness.runner.failCreate = true;
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const task = await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
    expect(task.task.status).toBe('FAILED');
    expect(task.run?.error).toContain('沙箱准备失败');

    const sandboxes = okData<Sandbox[]>(
      await api(harness.app, { method: 'GET', url: '/api/sandboxes' }),
    );
    expect(sandboxes[0]?.status).toBe('FAILED');
  });
});

describe('sandbox LLM gateway', () => {
  test('rejects requests without a valid sandbox token', async () => {
    const { app } = await setup();
    const missing = await app.inject({
      method: 'POST',
      url: '/internal/sandbox/llm',
      payload: { jobId: 'job-1', stepKey: 'step-1', userPrompt: 'hello' },
    });
    expect(missing.statusCode).toBe(401);

    const invalid = await app.inject({
      method: 'POST',
      url: '/internal/sandbox/llm',
      headers: { authorization: 'Bearer not-a-real-token' },
      payload: { jobId: 'job-1', stepKey: 'step-1', userPrompt: 'hello' },
    });
    expect(invalid.statusCode).toBe(401);
  });
});

describe('sandbox host edge cases', () => {
  test('generates a runner token when none is provided', async () => {
    const harness = await setup();
    const created = okData<SandboxHostCreated>(
      await api(harness.app, {
        method: 'POST',
        url: '/api/sandbox-hosts',
        payload: { name: 'runner-generated', endpoint: harness.runner.endpoint, capacity: 2 },
      }),
    );
    expect(created.token).toHaveLength(64);
    expect(created.host.hasToken).toBe(true);
  });

  test('keeps a draining host in DRAINING when its health check fails', async () => {
    const harness = await setup();
    const created = okData<SandboxHostCreated>(
      await api(harness.app, {
        method: 'POST',
        url: '/api/sandbox-hosts',
        payload: {
          name: 'runner-draining',
          endpoint: harness.runner.endpoint,
          token: 'wrong-runner-token-123456',
          capacity: 2,
        },
      }),
    );
    await api(harness.app, {
      method: 'POST',
      url: `/api/sandbox-hosts/${created.host.id}/status`,
      payload: { status: 'DRAINING' },
    });

    const check = okData<SandboxHostCheckResult>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandbox-hosts/${created.host.id}/check`,
      }),
    );
    expect(check.ok).toBe(false);

    const host = okData<SandboxHost>(
      await api(harness.app, {
        method: 'GET',
        url: `/api/sandbox-hosts/${created.host.id}`,
      }),
    );
    expect(host.status).toBe('DRAINING');
  });

  test('records the stop error when the runner fails to stop a sandbox', async () => {
    const harness = await setup();
    await registerHost(harness);
    harness.runner.holdExec = true;
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const active = await waitForSandbox(harness.app, (sandbox) => sandbox.status === 'RUNNING');
    harness.runner.failStop = true;
    const stopped = okData<SandboxDetail>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandboxes/${active.id}/stop`,
      }),
    );
    expect(stopped.status).toBe('FAILED');
    expect(stopped.error).toContain('运行器停止失败');

    // Retrying stop once the runner recovers succeeds and transitions to STOPPED.
    harness.runner.failStop = false;
    const retried = okData<SandboxDetail>(
      await api(harness.app, {
        method: 'POST',
        url: `/api/sandboxes/${active.id}/stop`,
      }),
    );
    expect(retried.status).toBe('STOPPED');
    expect(retried.error).toBeNull();

    harness.runner.releaseHeld();
    await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
  });
});

describe('sandbox LLM gateway job binding', () => {
  test('rejects a token whose job or step does not match', async () => {
    const harness = await setup();
    await registerHost(harness);
    harness.runner.holdExec = true;
    const workflowId = await createSandboxWorkflow(harness.app);
    const taskId = await createTask(harness.app, workflowId);
    await startTask(harness.app, taskId);

    const active = await waitForSandbox(harness.app, (sandbox) => sandbox.status === 'RUNNING');
    const detail = okData<SandboxDetail>(
      await api(harness.app, { method: 'GET', url: `/api/sandboxes/${active.id}` }),
    );
    const credentials = harness.runner.sandboxes.get(active.id);
    expect(credentials).toBeDefined();

    const response = await fetch(credentials!.gatewayUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${credentials!.token}`,
      },
      body: JSON.stringify({
        jobId: detail.jobs[0]!.id,
        stepKey: 'not-the-running-step',
        userPrompt: 'hello',
      }),
    });
    expect(response.status).toBe(403);

    harness.runner.releaseHeld();
    await waitForTaskStatus(harness.app, taskId, ['SUCCEEDED', 'FAILED']);
  });
});

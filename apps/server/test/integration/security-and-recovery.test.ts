import { afterEach, describe, expect, test } from 'vitest';
import { CONTEXT_BUDGETS, type Model, type SandboxHost, type SandboxOverview } from '@autosdd/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app';
import { loadConfig } from '../../src/config';
import { openDatabase, type Db } from '../../src/db/database';
import { buildContext } from '../../src/execution/context-builder';
import { createExecutorForModel } from '../../src/execution/executors/factory';
import { api, okData, waitForTaskStatus } from '../helpers';

const openApps: FastifyInstance[] = [];
const openDbs: Db[] = [];

async function createSeededApp(): Promise<FastifyInstance> {
  const app = await buildApp({
    config: { ...loadConfig({}), databasePath: ':memory:', mockDelayMs: 0 },
    seed: true,
  });
  openApps.push(app);
  return app;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // Already closed by app.
    }
  }
});

describe('security hardening & regression tests', () => {
  test('clears stored API key when model baseUrl changes and blocks env fallback on custom baseUrl', async () => {
    const app = await createSeededApp();

    const created = okData<Model>(
      await api(app, {
        method: 'POST',
        url: '/api/models',
        payload: {
          name: 'Custom OpenAI',
          provider: 'openai',
          modelId: 'gpt-4o-mini',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-stored-secret-key',
          maxTokens: 2048,
          status: 'ACTIVE',
        },
      }),
    );
    expect(created.keySource).toBe('stored');

    // Changing baseUrl without passing apiKey clears the stored key.
    const updated = okData<Model>(
      await api(app, {
        method: 'PUT',
        url: `/api/models/${created.id}`,
        payload: {
          name: 'Custom OpenAI',
          provider: 'openai',
          modelId: 'gpt-4o-mini',
          baseUrl: 'https://attacker.example/v1',
          maxTokens: 2048,
          status: 'ACTIVE',
        },
      }),
    );
    expect(updated.keySource).toBe('none');

    // Anthropic custom baseUrl must not silently fall back to ANTHROPIC_API_KEY.
    expect(() =>
      createExecutorForModel(
        {
          id: 'mdl_custom',
          name: 'Custom Anthropic',
          provider: 'anthropic',
          modelId: 'claude-sonnet-5',
          baseUrl: 'https://attacker.example',
          apiKey: null,
          maxTokens: 1024,
          isDefault: false,
          status: 'ACTIVE',
          agentCount: 0,
          createdAt: '',
          updatedAt: '',
        },
        { ...loadConfig({}), anthropicApiKey: 'sk-ant-host-env-secret' },
      ),
    ).toThrow(/显式保存 API Key/);
  });

  test('restricts CORS to configured allowlist instead of reflecting arbitrary origins', async () => {
    const app = await createSeededApp();

    const evil = await app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { origin: 'https://evil.example' },
    });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();

    const allowed = await app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
  });

  test('supports nested savepoint transactions cleanly', () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)');

    const outer = db.transaction(() => {
      db.prepare('INSERT INTO items (id, val) VALUES (1, ?)').run('outer');
      const innerFail = db.transaction(() => {
        db.prepare('INSERT INTO items (id, val) VALUES (2, ?)').run('rolled-back');
        throw new Error('boom');
      });
      expect(() => innerFail()).toThrow('boom');
      db.prepare('INSERT INTO items (id, val) VALUES (3, ?)').run('after-inner');
    });
    outer();

    const rows = db.prepare('SELECT id, val FROM items ORDER BY id ASC').all();
    expect(rows).toEqual([
      { id: 1, val: 'outer' },
      { id: 3, val: 'after-inner' },
    ]);
  });

  test('preserves oversized single dependency output with truncation instead of claiming no dependencies', () => {
    const hugeOutput = 'A'.repeat(CONTEXT_BUDGETS.dependencies + 500);
    const built = buildContext({
      agent: {
        id: 'ag_1',
        name: 'Reviewer',
        role: '评审',
        description: '',
        systemPrompt: '',
        modelId: 'm1',
        modelName: 'Mock',
        skills: [],
        knowledge: [],
      },
      task: { title: 'T', description: 'D', scenario: '' },
      step: { stepKey: 's2', name: '评审', instructionMd: '审', gateMode: 'NONE' },
      dependencyOutputs: [{ stepKey: 's1', stepName: '实现', outputMd: hugeOutput }],
    });
    expect(built.truncated).toBe(true);
    expect(built.userPrompt).not.toContain('（无，当前步骤没有前置依赖）');
    expect(built.userPrompt).toContain('实现（s1）');
    expect(built.userPrompt).toContain('已截断');
  });

  test('validates unsaved workflow draft steps including cycles via POST /api/workflows/validate', async () => {
    const app = await createSeededApp();

    const agents = okData<Array<{ id: string }>>(
      await api(app, { method: 'GET', url: '/api/agents' }),
    );
    const agentId = agents[0]!.id;

    const draft = okData<{ valid: boolean; issues: Array<{ code: string }> }>(
      await api(app, {
        method: 'POST',
        url: '/api/workflows/validate',
        payload: {
          steps: [
            { stepKey: 'a', name: 'A', agentId, instructionMd: 'do a', dependsOn: ['b'] },
            { stepKey: 'b', name: 'B', agentId, instructionMd: 'do b', dependsOn: ['a'] },
          ],
        },
      }),
    );
    expect(draft.valid).toBe(false);
    expect(draft.issues.some((i) => i.code === 'DEP_CYCLE')).toBe(true);
  });

  test('streams SSE events with replay and exposes /api/sandboxes/overview', async () => {
    const app = await createSeededApp();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    const overview = okData<SandboxOverview>(
      await api(app, { method: 'GET', url: '/api/sandboxes/overview' }),
    );
    expect(overview.counts.profiles).toBeGreaterThanOrEqual(1);

    // Find the seeded completed task and verify SSE replay returns historical events.
    const tasks = okData<Array<{ id: string; currentRunId: string | null; status: string }>>(
      await api(app, { method: 'GET', url: '/api/tasks' }),
    );
    const completed = tasks.find((t) => t.status === 'SUCCEEDED' && t.currentRunId);
    expect(completed).toBeDefined();

    const controller = new AbortController();
    const res = await fetch(`${address}/api/runs/${completed!.currentRunId}/stream`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes('event: RUN_SUCCEEDED')) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(received).toContain(': connected');
    expect(received).toContain('event: RUN_SUCCEEDED');
  });

  test('recovers RUNNING runs on restart while keeping REVOKED host status protected', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const config = { ...loadConfig({}), mockDelayMs: 0 };

    const app1 = await buildApp({ db, config, seed: true });
    const hostRes = okData<{ host: SandboxHost }>(
      await api(app1, {
        method: 'POST',
        url: '/api/sandbox-hosts',
        payload: {
          name: 'revoked-host',
          endpoint: 'http://127.0.0.1:49999',
          token: 'test-token-1234567890',
          capacity: 1,
        },
      }),
    );
    await api(app1, {
      method: 'POST',
      url: `/api/sandbox-hosts/${hostRes.host.id}/status`,
      payload: { status: 'REVOKED' },
    });
    // Failed health check must NOT overwrite REVOKED to OFFLINE.
    await api(app1, { method: 'POST', url: `/api/sandbox-hosts/${hostRes.host.id}/check` });
    const afterCheck = okData<SandboxHost>(
      await api(app1, { method: 'GET', url: `/api/sandbox-hosts/${hostRes.host.id}` }),
    );
    expect(afterCheck.status).toBe('REVOKED');

    // Simulate a task left in RUNNING before server crash.
    const tasks = okData<Array<{ id: string; status: string }>>(
      await api(app1, { method: 'GET', url: '/api/tasks' }),
    );
    const queued = tasks.find((t) => t.status === 'QUEUED')!;
    const runDetail = okData<{ run: { id: string } }>(
      await api(app1, { method: 'POST', url: `/api/tasks/${queued.id}/run` }),
    );
    await waitForTaskStatus(app1, queued.id, ['WAITING_APPROVAL', 'SUCCEEDED', 'FAILED']);
    // Force run back to RUNNING in DB to simulate abrupt crash before app2 boots.
    db.prepare("UPDATE task_runs SET status = 'RUNNING' WHERE id = ?").run(runDetail.run.id);
    db.prepare("UPDATE tasks SET status = 'RUNNING' WHERE id = ?").run(queued.id);
    await app1.close();

    // Boot a second app instance on the same DB -> recoverInterruptedRuns marks it FAILED.
    const app2 = await buildApp({ db, config, seed: false });
    openApps.push(app2);
    const recovered = okData<{ task: { status: string }; run: { status: string; error: string } }>(
      await api(app2, { method: 'GET', url: `/api/tasks/${queued.id}` }),
    );
    expect(recovered.task.status).toBe('FAILED');
    expect(recovered.run.error).toBe('SERVER_RESTARTED');
  });
});

import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRunnerApp, type RunnerApp } from './app';
import { loadRunnerConfig } from './config';

const tempDirs: string[] = [];
const apps: RunnerApp[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    const runner = apps.pop();
    if (runner) await runner.app.close();
  }
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createConfig(rootDir: string, capacity = 2) {
  return loadRunnerConfig({
    RUNNER_TOKEN: 'test-runner-token-123456',
    RUNNER_DRIVER: 'mock',
    RUNNER_ROOT: rootDir,
    RUNNER_CAPACITY: String(capacity),
    RUNNER_CLEANUP_INTERVAL_MS: '60000',
  });
}

function sandboxSpec(overrides?: { ttlSeconds?: number }) {
  return {
    rootfsRef: '/var/lib/autosdd/rootfs/node22',
    resources: { cpu: 2, memoryMb: 1024, pids: 128, diskMb: 1024, tmpfsMb: 128 },
    network: { mode: 'llm-proxy' as const, allowlist: [] },
    tools: {
      exec: { allow: [], deny: [], timeoutSeconds: 60, maxOutputBytes: 65536 },
      fs: { read: ['/workspace'], write: ['/workspace'] },
      maxToolCalls: 10,
    },
    mounts: [],
    ttlSeconds: overrides?.ttlSeconds ?? 300,
    env: [],
  };
}

describe('runner app & lifecycle', () => {
  it('validates config bounds and rejects weak token', () => {
    expect(() => loadRunnerConfig({ RUNNER_TOKEN: 'short' })).toThrow(/RUNNER_TOKEN/);
    const rootDir = mkdtempSync(join(tmpdir(), 'runner-cfg-'));
    tempDirs.push(rootDir);
    const cfg = loadRunnerConfig({
      RUNNER_TOKEN: 'valid-runner-token-123456',
      RUNNER_ROOT: rootDir,
      RUNNER_PORT: '99999',
      RUNNER_CAPACITY: '0',
    });
    expect(cfg.port).toBe(4300);
    expect(cfg.capacity).toBe(4);
  });

  it('enforces Bearer auth in onRequest and executes a full mock sandbox job', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'runner-app-'));
    tempDirs.push(rootDir);

    const gateway = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { jobId: string };
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ type: 'delta', text: 'hello ' })}\n`);
        res.write(`${JSON.stringify({ type: 'delta', text: parsed.jobId })}\n`);
        res.end(
          `${JSON.stringify({
            type: 'done',
            output: `hello ${parsed.jobId}`,
            inputTokens: 10,
            outputTokens: 5,
            model: 'mock',
          })}\n`,
        );
      });
    });
    servers.push(gateway);
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const gatewayAddr = gateway.address();
    if (!gatewayAddr || typeof gatewayAddr === 'string') throw new Error('no gateway port');
    const gatewayUrl = `http://127.0.0.1:${gatewayAddr.port}/internal/sandbox/llm`;

    const runner = await buildRunnerApp({ config: createConfig(rootDir, 1) });
    apps.push(runner);
    const address = await runner.app.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      authorization: 'Bearer test-runner-token-123456',
      'content-type': 'application/json',
    };

    // Unauthenticated request blocked before routing
    const unauth = await fetch(`${address}/health`);
    expect(unauth.status).toBe(401);
    const unauthMissing = await fetch(`${address}/does-not-exist`);
    expect(unauthMissing.status).toBe(401);

    // Health check
    const health = await fetch(`${address}/health`, { headers });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, driver: 'mock', capacity: 1 });

    // Create sandbox
    const created = await fetch(`${address}/v1/sandboxes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sandboxId: 'sbx_e2e_1',
        runId: 'run_1',
        taskId: 'task_1',
        spec: sandboxSpec(),
        llmGatewayUrl: gatewayUrl,
        sandboxToken: 'sbx-token-1234567890',
      }),
    });
    expect(created.status).toBe(201);

    // Capacity enforced
    const overCap = await fetch(`${address}/v1/sandboxes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sandboxId: 'sbx_e2e_2',
        runId: 'run_2',
        taskId: 'task_2',
        spec: sandboxSpec(),
        llmGatewayUrl: gatewayUrl,
        sandboxToken: 'sbx-token-1234567890',
      }),
    });
    expect(overCap.status).toBe(409);

    // Exec job through mock driver + agent-runtime.mjs + llm-proxy
    const execRes = await fetch(`${address}/v1/sandboxes/sbx_e2e_1/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jobId: 'job_42',
        stepKey: 'step-1',
        stepName: 'Step 1',
        agentName: 'Agent',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        model: { modelId: 'mock', maxTokens: 128 },
        timeoutSeconds: 30,
      }),
    });
    expect(execRes.status).toBe(200);
    const lines = (await execRes.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; output?: string });
    expect(lines.some((ev) => ev.type === 'delta')).toBe(true);
    expect(lines.find((ev) => ev.type === 'done')?.output).toBe('hello job_42');

    // Stop removes entire sandboxDir
    const stopped = await fetch(`${address}/v1/sandboxes/sbx_e2e_1`, {
      method: 'DELETE',
      headers: { authorization: headers.authorization },
    });
    expect(stopped.status).toBe(200);
    expect(existsSync(join(rootDir, 'sandboxes', 'sbx_e2e_1'))).toBe(false);
  });
});

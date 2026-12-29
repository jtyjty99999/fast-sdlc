#!/usr/bin/env node
// Sandbox-side runtime. Uses Node built-ins only; it never receives model API
// keys or the sandbox token. LLM traffic goes through the runner-local proxy.

import { readFileSync } from 'node:fs';
import http from 'node:http';

const jobPath = process.argv[2] ?? process.env.JOB_PATH;
const socketPath = process.env.LLM_SOCKET;
const llmHost = process.env.LLM_HOST ?? '127.0.0.1';
const llmPort = Number(process.env.LLM_PORT ?? '0');
const REQUEST_PATH = '/v1/complete';
const MAX_LINE_BUFFER = 4 * 1024 * 1024;

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function fail(message, code = 'SANDBOX_RUNTIME_ERROR') {
  emit({ type: 'error', code, message });
  process.exitCode = 1;
}

function readJob(path) {
  if (!path) throw new Error('缺少作业文件路径');
  const raw = readFileSync(path, 'utf8');
  const job = JSON.parse(raw);
  if (!job || typeof job.jobId !== 'string' || typeof job.stepKey !== 'string') {
    throw new Error('作业文件格式不合法');
  }
  return job;
}

function requestOptions() {
  const base = {
    method: 'POST',
    path: REQUEST_PATH,
    headers: {
      'content-type': 'application/json',
      accept: 'application/x-ndjson',
    },
  };
  if (socketPath) return { ...base, socketPath };
  if (!Number.isInteger(llmPort) || llmPort <= 0) {
    throw new Error('缺少 LLM 代理地址');
  }
  return { ...base, host: llmHost, port: llmPort };
}

function forward(job) {
  return new Promise((resolve, reject) => {
    const timeoutMs =
      Number.isFinite(job.timeoutSeconds) && job.timeoutSeconds > 0
        ? job.timeoutSeconds * 1000
        : 300_000;
    const request = http.request(requestOptions(), (response) => {
      if (response.statusCode !== 200) {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          if (body.length < 2000) body += chunk;
        });
        response.on('end', () => {
          let message = `LLM 网关返回 HTTP ${response.statusCode}`;
          try {
            const parsed = JSON.parse(body);
            message = parsed?.error?.message ?? message;
          } catch {
            // Non-JSON upstream errors keep the status message.
          }
          reject(new Error(message));
        });
        return;
      }

      response.setEncoding('utf8');
      let buffer = '';
      let sawDone = false;

      const consume = (line) => {
        const text = line.trim();
        if (!text) return;
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (!event || typeof event.type !== 'string') return;
        if (event.type === 'delta' && typeof event.text === 'string') {
          emit({ type: 'delta', text: event.text });
          return;
        }
        if (event.type === 'done') {
          sawDone = true;
          emit(event);
          return;
        }
        if (event.type === 'error') {
          reject(new Error(typeof event.message === 'string' ? event.message : '模型执行失败'));
        }
      };

      response.on('data', (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          consume(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
        if (buffer.length > MAX_LINE_BUFFER) {
          request.destroy(new Error('LLM 网关响应单行超过 4MB 上限'));
        }
      });
      response.on('end', () => {
        consume(buffer);
        if (!sawDone) reject(new Error('LLM 网关响应意外结束'));
        else resolve();
      });
      response.on('error', reject);
    });

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error('沙箱作业超时'));
    });
    request.on('error', reject);
    request.end(JSON.stringify(job));
  });
}

async function main() {
  let job;
  try {
    job = readJob(jobPath);
  } catch (error) {
    fail(error instanceof Error ? error.message : '无法读取作业');
    return;
  }

  try {
    await forward(job);
  } catch (error) {
    fail(error instanceof Error ? error.message : '沙箱运行时失败');
  }
}

await main();

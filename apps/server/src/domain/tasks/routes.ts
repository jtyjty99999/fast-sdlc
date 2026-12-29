import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  TASK_STATUSES,
  approvalInputSchema,
  taskInputSchema,
  type ApprovalInput,
  type RunEvent,
  type TaskInput,
} from '@autosdd/shared';
import { AppError } from '../../http/errors';
import { parseBody, parseQuery, sendOk } from '../../http/respond';
import type { TaskService } from './service';

interface IdParams {
  id: string;
}

interface RunParams {
  runId: string;
}

interface RunStepParams extends RunParams {
  stepRunId: string;
}

const listQuerySchema = z.object({
  status: z.enum(TASK_STATUSES).optional(),
  q: z.string().trim().max(200).optional(),
});

const eventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

const SSE_HEARTBEAT_MS = 15_000;
const SSE_REPLAY_BATCH_SIZE = 1000;
const MAX_SSE_CLIENTS = 100;

function writeSse(raw: ServerResponse, event: RunEvent): void {
  if (raw.destroyed || raw.writableEnded) return;
  raw.write(`id: ${event.id}\n`);
  raw.write(`event: ${event.type}\n`);
  raw.write(`data: ${JSON.stringify(event)}\n\n`);
}

export interface TaskRouteOptions {
  corsOrigins?: readonly string[];
}

export async function registerTaskRoutes(
  app: FastifyInstance,
  service: TaskService,
  options: TaskRouteOptions = {},
): Promise<void> {
  const activeStreams = new Set<() => void>();

  app.addHook('onClose', async () => {
    for (const closeStream of [...activeStreams]) {
      closeStream();
    }
    activeStreams.clear();
  });

  app.get('/api/tasks', async (request, reply) => {
    const query = parseQuery(listQuerySchema, request.query);
    return sendOk(reply, service.list(query));
  });

  app.post('/api/tasks', async (request, reply) => {
    const input = parseBody<TaskInput>(taskInputSchema, request.body);
    return sendOk(reply, service.create(input), 201);
  });

  app.get<{ Params: IdParams }>('/api/tasks/:id', async (request, reply) =>
    sendOk(reply, service.detail(request.params.id)),
  );

  app.post<{ Params: IdParams }>('/api/tasks/:id/run', async (request, reply) =>
    sendOk(reply, await service.run(request.params.id)),
  );

  app.post<{ Params: IdParams }>('/api/tasks/:id/cancel', async (request, reply) =>
    sendOk(reply, service.cancel(request.params.id)),
  );

  app.get<{ Params: IdParams }>('/api/tasks/:id/runs', async (request, reply) =>
    sendOk(reply, service.listRuns(request.params.id)),
  );

  app.get<{ Params: RunParams }>('/api/runs/:runId', async (request, reply) =>
    sendOk(reply, service.getRun(request.params.runId)),
  );

  app.get<{ Params: RunParams }>('/api/runs/:runId/events', async (request, reply) => {
    const query = parseQuery(eventsQuerySchema, request.query);
    return sendOk(
      reply,
      service.listEvents(request.params.runId, query.after ?? 0, query.limit ?? 1000),
    );
  });

  app.get<{ Params: RunParams }>('/api/runs/:runId/stream', (request, reply) => {
    const { runId } = request.params;
    service.getRun(runId);

    if (activeStreams.size >= MAX_SSE_CLIENTS) {
      throw new AppError(429, 'TOO_MANY_STREAMS', '当前实时事件流连接数已达上限，请稍后再试');
    }

    const query = parseQuery(eventsQuerySchema, request.query);
    const header = request.headers['last-event-id'];
    const headerCursor = typeof header === 'string' ? Number(header) : 0;
    const initialCursor = Math.max(
      query.after ?? 0,
      Number.isFinite(headerCursor) ? headerCursor : 0,
    );

    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    const origin = request.headers.origin;
    if (origin && options.corsOrigins?.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers.Vary = 'Origin';
    }

    reply.hijack();
    reply.raw.writeHead(200, headers);
    reply.raw.write(': connected\n\n');

    let cursor = initialCursor;
    let replaying = true;
    let closed = false;
    const buffered: RunEvent[] = [];

    const send = (event: RunEvent): void => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      if (event.id <= cursor) return;
      cursor = event.id;
      writeSse(reply.raw, event);
    };

    const unsubscribe = service.subscribe(runId, (event) => {
      if (closed) return;
      if (replaying) {
        buffered.push(event);
        return;
      }
      send(event);
    });

    const heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
        return;
      }
      reply.raw.write(': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      activeStreams.delete(closeStream);
    };

    const closeStream = (): void => {
      cleanup();
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    activeStreams.add(closeStream);
    request.raw.on('close', cleanup);
    reply.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);

    try {
      // Paginate through all historical events so large runs never silently drop events.
      let replayCursor = initialCursor;
      while (!closed) {
        const batch = service.listEvents(runId, replayCursor, SSE_REPLAY_BATCH_SIZE);
        for (const event of batch) {
          send(event);
        }
        if (batch.length < SSE_REPLAY_BATCH_SIZE) break;
        replayCursor = batch[batch.length - 1]!.id;
      }
      replaying = false;
      for (const event of buffered.sort((a, b) => a.id - b.id)) {
        send(event);
      }
      buffered.length = 0;
    } catch {
      closeStream();
    }
  });

  app.post<{ Params: RunStepParams }>(
    '/api/runs/:runId/steps/:stepRunId/approval',
    async (request, reply) => {
      const input = parseBody<ApprovalInput>(approvalInputSchema, request.body);
      return sendOk(
        reply,
        service.approve(request.params.runId, request.params.stepRunId, input),
      );
    },
  );
}

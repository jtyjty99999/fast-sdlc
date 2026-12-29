import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  agentInputSchema,
  agentMountInputSchema,
  type AgentInput,
  type AgentMountInput,
} from '@autosdd/shared';
import { parseBody, parseQuery, sendOk } from '../../http/respond';
import type { AgentService } from './service';

interface IdParams {
  id: string;
}

const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
});

export async function registerAgentRoutes(
  app: FastifyInstance,
  service: AgentService,
): Promise<void> {
  app.get('/api/agents', async (request, reply) => {
    const query = parseQuery(listQuerySchema, request.query);
    return sendOk(reply, service.list(query.q));
  });

  app.post('/api/agents', async (request, reply) => {
    const input = parseBody<AgentInput>(agentInputSchema, request.body);
    return sendOk(reply, service.create(input), 201);
  });

  app.get<{ Params: IdParams }>('/api/agents/:id', async (request, reply) =>
    sendOk(reply, service.get(request.params.id)),
  );

  app.put<{ Params: IdParams }>('/api/agents/:id', async (request, reply) => {
    const input = parseBody<AgentInput>(agentInputSchema, request.body);
    return sendOk(reply, service.update(request.params.id, input));
  });

  app.delete<{ Params: IdParams }>('/api/agents/:id', async (request, reply) => {
    service.remove(request.params.id);
    return sendOk(reply, { deleted: true });
  });

  app.put<{ Params: IdParams }>('/api/agents/:id/mounts', async (request, reply) => {
    const input = parseBody<AgentMountInput>(agentMountInputSchema, request.body);
    return sendOk(reply, service.setMounts(request.params.id, input));
  });

  app.get<{ Params: IdParams }>('/api/agents/:id/context-preview', async (request, reply) =>
    sendOk(reply, service.contextPreview(request.params.id)),
  );
}

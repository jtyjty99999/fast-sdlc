import type { FastifyInstance } from 'fastify';
import {
  matchInputSchema,
  workflowInputSchema,
  workflowValidateDraftSchema,
  type MatchInput,
  type WorkflowInput,
  type WorkflowValidateDraftInput,
} from '@autosdd/shared';
import { parseBody, sendOk } from '../../http/respond';
import type { WorkflowService } from './service';

interface IdParams {
  id: string;
}

export async function registerWorkflowRoutes(
  app: FastifyInstance,
  service: WorkflowService,
): Promise<void> {
  app.get('/api/workflows', async (_request, reply) => sendOk(reply, service.list()));

  app.post('/api/workflows', async (request, reply) => {
    const input = parseBody<WorkflowInput>(workflowInputSchema, request.body);
    return sendOk(reply, service.create(input), 201);
  });

  app.post('/api/workflows/match', async (request, reply) => {
    const input = parseBody<MatchInput>(matchInputSchema, request.body);
    return sendOk(reply, service.match(input));
  });

  app.get<{ Params: IdParams }>('/api/workflows/:id', async (request, reply) =>
    sendOk(reply, service.get(request.params.id)),
  );

  app.put<{ Params: IdParams }>('/api/workflows/:id', async (request, reply) => {
    const input = parseBody<WorkflowInput>(workflowInputSchema, request.body);
    return sendOk(reply, service.update(request.params.id, input));
  });

  app.delete<{ Params: IdParams }>('/api/workflows/:id', async (request, reply) => {
    service.remove(request.params.id);
    return sendOk(reply, { deleted: true });
  });

  app.post('/api/workflows/validate', async (request, reply) => {
    const input = parseBody<WorkflowValidateDraftInput>(workflowValidateDraftSchema, request.body);
    return sendOk(reply, service.validateDraft(input.steps));
  });

  app.post<{ Params: IdParams }>('/api/workflows/:id/validate', async (request, reply) => {
    const hasSteps =
      request.body !== undefined &&
      request.body !== null &&
      typeof request.body === 'object' &&
      'steps' in request.body;
    const draftSteps = hasSteps
      ? parseBody<WorkflowValidateDraftInput>(workflowValidateDraftSchema, request.body).steps
      : undefined;
    return sendOk(reply, service.validate(request.params.id, draftSteps));
  });
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  sandboxHostInputSchema,
  sandboxHostStatusSchema,
  sandboxListQuerySchema,
  sandboxProfileInputSchema,
  sandboxProfileListQuerySchema,
  type SandboxHostInputSchema,
  type SandboxListQuery,
  type SandboxProfileInputSchema,
  type SandboxProfileListQuery,
} from '@autosdd/shared';
import { parseBody, parseQuery, sendOk } from '../../http/respond';
import type { SandboxService } from './service';

interface IdParams {
  id: string;
}

const statusBodySchema = z.object({ status: sandboxHostStatusSchema });

export async function registerSandboxRoutes(
  app: FastifyInstance,
  service: SandboxService,
): Promise<void> {
  // ------------------------------------------------------------ profiles

  app.get('/api/sandbox-profiles', async (request, reply) => {
    const query = parseQuery<SandboxProfileListQuery>(
      sandboxProfileListQuerySchema,
      request.query,
    );
    return sendOk(reply, service.listProfiles(query));
  });

  app.post('/api/sandbox-profiles', async (request, reply) => {
    const input = parseBody<SandboxProfileInputSchema>(
      sandboxProfileInputSchema,
      request.body,
    );
    return sendOk(reply, service.createProfile(input), 201);
  });

  app.get<{ Params: IdParams }>('/api/sandbox-profiles/:id', async (request, reply) =>
    sendOk(reply, service.getProfile(request.params.id)),
  );

  app.put<{ Params: IdParams }>('/api/sandbox-profiles/:id', async (request, reply) => {
    const input = parseBody<SandboxProfileInputSchema>(
      sandboxProfileInputSchema,
      request.body,
    );
    return sendOk(reply, service.updateProfile(request.params.id, input));
  });

  app.delete<{ Params: IdParams }>('/api/sandbox-profiles/:id', async (request, reply) => {
    service.removeProfile(request.params.id);
    return sendOk(reply, { deleted: true });
  });

  // --------------------------------------------------------------- hosts

  app.get('/api/sandbox-hosts', async (_request, reply) =>
    sendOk(reply, service.listHosts()),
  );

  app.post('/api/sandbox-hosts', async (request, reply) => {
    const input = parseBody<SandboxHostInputSchema>(sandboxHostInputSchema, request.body);
    return sendOk(reply, service.createHost(input), 201);
  });

  app.get<{ Params: IdParams }>('/api/sandbox-hosts/:id', async (request, reply) =>
    sendOk(reply, service.getHost(request.params.id)),
  );

  app.put<{ Params: IdParams }>('/api/sandbox-hosts/:id', async (request, reply) => {
    const input = parseBody<SandboxHostInputSchema>(sandboxHostInputSchema, request.body);
    return sendOk(reply, service.updateHost(request.params.id, input));
  });

  app.delete<{ Params: IdParams }>('/api/sandbox-hosts/:id', async (request, reply) => {
    service.removeHost(request.params.id);
    return sendOk(reply, { deleted: true });
  });

  app.post<{ Params: IdParams }>('/api/sandbox-hosts/:id/check', async (request, reply) =>
    sendOk(reply, await service.checkHost(request.params.id)),
  );

  app.post<{ Params: IdParams }>('/api/sandbox-hosts/:id/status', async (request, reply) => {
    const body = parseBody(statusBodySchema, request.body);
    return sendOk(reply, service.setHostStatus(request.params.id, body.status));
  });

  // ----------------------------------------------------------- sandboxes

  app.get('/api/sandboxes/overview', async (_request, reply) =>
    sendOk(reply, service.overview()),
  );

  app.get('/api/sandboxes', async (request, reply) => {
    const query = parseQuery<SandboxListQuery>(sandboxListQuerySchema, request.query);
    return sendOk(reply, service.listSandboxes(query));
  });

  app.get<{ Params: IdParams }>('/api/sandboxes/:id', async (request, reply) =>
    sendOk(reply, service.getSandbox(request.params.id)),
  );

  app.post<{ Params: IdParams }>('/api/sandboxes/:id/stop', async (request, reply) =>
    sendOk(reply, await service.stopSandbox(request.params.id)),
  );

  app.delete<{ Params: IdParams }>('/api/sandboxes/:id', async (request, reply) => {
    service.removeSandbox(request.params.id);
    return sendOk(reply, { deleted: true });
  });
}

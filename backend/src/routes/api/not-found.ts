import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logAccess } from '../../utils/logAccess';
import { apiNotFound } from '../../utils/apiNotFound';

export default async (fastify: FastifyInstance): Promise<void> => {
  fastify.get('/*', (req: FastifyRequest, reply: FastifyReply) => {
    logAccess(req);
    return apiNotFound(reply);
  });
};

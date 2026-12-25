import { FastifyReply } from 'fastify';

/** The answer for an address under /api that no route matches, whatever the method */
export const apiNotFound = (reply: FastifyReply): FastifyReply =>
  reply.code(404).send({
    error: 'NotFound',
    message:
      'No API route matches this method and address. Object keys and paths in URLs must be ' +
      "URL-safe base64, or standard base64 with '/' sent as %2F.",
  });

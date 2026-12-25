import https from 'https';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import axios from 'axios';

import { logAccess } from '../../../utils/logAccess';
import {
  getNotificationsSchema,
  putNotificationsSchema,
  deleteNotificationSchema,
  testEndpointSchema,
} from '../../../schemas';
import { BucketParams, NotificationParams, NotificationConfigBody, TestEndpointBody } from '../../../types';
import { HttpStatus } from '../../../utils/httpStatus';
import { handleS3Error } from '../../../utils/errorHandler';
import { auditLogExtended, AuditEventType } from '../../../utils/auditLog';
import {
  assertSupportedEndpoint,
  deleteNotification,
  listNotifications,
  loggableEndpoint,
  NotificationError,
  saveNotifications,
} from '../../../utils/rgwNotifications';

/**
 * Longer than the slowness worth reporting: RGW waits for the endpoint far
 * longer than this, so a slow endpoint must not look unreachable
 */
const TEST_TIMEOUT_MS = 10000;

const sendError = async (error: unknown, req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  if (error instanceof NotificationError) {
    req.log.warn({ code: error.code }, error.message);
    await reply.code(error.statusCode).send({ error: error.code, message: error.message });
  } else if ((error as Error | undefined)?.name === 'NoSuchBucket') {
    // RGW sends no message with this one
    await reply.code(HttpStatus.NOT_FOUND).send({ error: 'NoSuchBucket', message: 'The bucket does not exist' });
  } else {
    await handleS3Error(error, reply, req.log);
  }
};

/** A record shaped like those RGW sends, but with an event name of its own */
const testPayload = () => ({
  Records: [
    {
      eventVersion: '2.2',
      eventSource: 'ceph:s3',
      awsRegion: '',
      eventTime: '0.000000',
      eventName: 's3:TestEvent',
      userIdentity: { principalId: 's4admin' },
      requestParameters: { sourceIPAddress: '' },
      responseElements: { 'x-amz-request-id': '', 'x-amz-id-2': '' },
      s3: {
        s3SchemaVersion: '1.0',
        configurationId: 'test',
        bucket: { name: 'test-bucket', ownerIdentity: { principalId: 's4admin' }, arn: '', id: 'test-bucket' },
        object: {
          key: 'test-object.txt',
          size: 0,
          eTag: '',
          versionId: '',
          sequencer: '',
          metadata: [] as unknown[],
          tags: [] as unknown[],
        },
      },
      eventId: '',
      opaqueData: '',
    },
  ],
});

/**
 * Bucket notifications, kept by the storage engine itself and shared with any
 * other S3 tool
 */
export default async (fastify: FastifyInstance): Promise<void> => {
  /**
   * GET /:bucketName - Get the notification rules of a bucket
   */
  fastify.get<{ Params: BucketParams }>('/:bucketName', { schema: getNotificationsSchema }, async (req, reply) => {
    logAccess(req);
    const { bucketName } = req.params;

    try {
      reply.send(await listNotifications(bucketName));
    } catch (error) {
      await sendError(error, req, reply);
    }
  });

  /**
   * PUT /:bucketName - Replace the notification rules of a bucket
   *
   * Rules that S4 cannot fully represent are left as they are.
   */
  fastify.put<{ Params: BucketParams; Body: NotificationConfigBody }>(
    '/:bucketName',
    { schema: putNotificationsSchema },
    async (req, reply) => {
      logAccess(req);
      const { bucketName } = req.params;
      const { notifications, revision } = req.body;

      try {
        await saveNotifications(bucketName, notifications, revision);

        // Audit log
        if (req.user) {
          auditLogExtended({
            user: req.user,
            eventType: AuditEventType.NOTIFICATION_CREATE,
            action: 'create',
            resource: `notification:${bucketName}`,
            status: 'success',
            details: `Set ${notifications.length} notification(s)`,
            clientIp: req.ip || 'unknown',
          });
        }

        reply.send({ message: 'Notification configuration updated successfully' });
      } catch (error) {
        await sendError(error, req, reply);
      }
    },
  );

  /**
   * DELETE /:bucketName/:notificationId - Remove a single notification rule
   */
  fastify.delete<{ Params: NotificationParams }>(
    '/:bucketName/:notificationId',
    { schema: deleteNotificationSchema },
    async (req, reply) => {
      logAccess(req);
      const { bucketName, notificationId } = req.params;

      try {
        await deleteNotification(bucketName, notificationId);

        // Audit log
        if (req.user) {
          auditLogExtended({
            user: req.user,
            eventType: AuditEventType.NOTIFICATION_DELETE,
            action: 'delete',
            resource: `notification:${bucketName}/${notificationId}`,
            status: 'success',
            clientIp: req.ip || 'unknown',
          });
        }

        reply.send({ message: 'Notification removed successfully' });
      } catch (error) {
        await sendError(error, req, reply);
      }
    },
  );

  /**
   * POST /test-endpoint - Test an HTTP endpoint by sending a sample S3 event
   *
   * Reports whether the endpoint is reachable and how long it takes to answer.
   * URLs that no rule can be saved with are refused without sending anything.
   * The request comes from this server, not from the storage engine, so the two
   * may not trust the same certificates.
   */
  fastify.post<{ Body: TestEndpointBody }>('/test-endpoint', { schema: testEndpointSchema }, async (req, reply) => {
    logAccess(req);
    const { endpoint, verifySsl = true } = req.body;
    const audit = (status: 'success' | 'failure', details: string) => {
      if (req.user) {
        auditLogExtended({
          user: req.user,
          eventType: AuditEventType.NOTIFICATION_TEST,
          action: 'test',
          resource: `notification:endpoint`,
          status,
          details,
          clientIp: req.ip || 'unknown',
        });
      }
    };

    try {
      assertSupportedEndpoint(endpoint);
    } catch (error) {
      return sendError(error, req, reply);
    }

    // Explicit, so that NODE_TLS_REJECT_UNAUTHORIZED cannot hide a bad certificate.
    // Keeps the CA bundle that server.ts loads, if it found one
    const { ca } = https.globalAgent.options;
    const httpsAgent = new https.Agent({
      rejectUnauthorized: verifySsl,
      ...(Array.isArray(ca) && ca.length === 0 ? {} : { ca }),
    });

    const start = Date.now();
    try {
      const response = await axios.post(endpoint, testPayload(), {
        timeout: TEST_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json' },
        validateStatus: () => true, // Accept any HTTP status
        maxRedirects: 0, // RGW does not follow redirects either
        httpsAgent,
      });
      const responseTimeMs = Date.now() - start;

      const isSuccess = response.status >= 200 && response.status < 300;
      audit('success', `Endpoint ${loggableEndpoint(endpoint)} responded with status ${response.status}`);

      reply.send({
        success: true,
        statusCode: response.status,
        responseTimeMs,
        message: `Endpoint responded with status ${response.status}`,
        warning: !isSuccess ? `Endpoint returned non-success status ${response.status}` : undefined,
      });
    } catch (error) {
      const responseTimeMs = Date.now() - start;
      const errMsg = error instanceof Error ? error.message : 'Unknown error';
      // The error code, not the message, which may quote parts of the URL
      const reason = (error as { code?: string }).code || 'request failed';
      audit('failure', `Endpoint ${loggableEndpoint(endpoint)} failed: ${reason}`);

      reply.code(HttpStatus.BAD_REQUEST).send({
        success: false,
        responseTimeMs,
        message: `Failed to reach endpoint: ${errMsg}`,
      });
    }
  });
};

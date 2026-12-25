# Backend Architecture

The S4 backend is a TypeScript-based Fastify application that provides a RESTful API for storage operations, serves the React frontend, and manages streaming file transfers.

## Technology Stack

- **Framework**: Fastify 5 (high-performance Node.js web framework)
- **Runtime**: Node.js 22.15+
- **Language**: TypeScript
- **S3 Client**: AWS SDK v3
- **Notifications**: Native RGW bucket notifications (`@aws-sdk/client-sns` and `client-s3`)
- **Authentication**: JWT (jsonwebtoken)
- **Validation**: Fastify JSON Schema
- **Logging**: Pino (Fastify's built-in logger)
- **Testing**: Jest with aws-sdk-client-mock

## Architecture Principles

### 1. Fastify Plugin Pattern

All routes and plugins follow the Fastify plugin pattern for modular composition.

**Pattern**:

```typescript
export default async (fastify: FastifyInstance): Promise<void> => {
  fastify.get('/endpoint', async (req, reply) => {
    // handler logic
  });
};
```

**Benefits**:

- Automatic route loading via `@fastify/autoload`
- Encapsulation and reusability
- Plugin-specific hooks and decorators
- Clear dependency injection

### 2. Streaming Architecture

**Critical Design Decision**: All file operations use streaming with no intermediate storage.

**Implementation**:

- **Uploads**: `@aws-sdk/lib-storage` with multipart uploads
- **Downloads**: Direct stream from S3 to HTTP response
- **Transfers**: Pipe from source stream to destination stream
- **Concurrency Control**: `p-limit` to prevent overwhelming endpoints

**Memory Characteristics**:

- Base memory: ~50MB per concurrent operation
- HuggingFace 7B model import: ~256MB peak
- No file size limits (beyond disk space)

### 3. Type Safety

Comprehensive TypeScript types with minimal `as any` usage.

**Type System**:

```typescript
// Centralized types in src/types.ts
interface TypedRequest<TParams, TQuery, TBody> extends FastifyRequest {
  params: TParams;
  query: TQuery;
  body: TBody;
  user?: AuthUser;
}

// Route parameter types
type BucketParams = { bucketName: string };
type ObjectParams = { bucketName: string; encodedKey: string };

// Query parameter types
type ObjectQueryParams = {
  prefix?: string;
  continuationToken?: string;
  maxKeys?: string;
  q?: string;
  mode?: 'startsWith' | 'contains';
};
```

**Justified `as any` Usage**:

- Only 7 instances in production code
- All have `// JUSTIFICATION:` comments
- Located in error logging, disclaimer, and transfer routes

### 4. Centralized Error Handling

Consistent error handling via utility functions.

**Pattern**:

```typescript
import { handleS3Error, handleError } from '../../../utils/errorHandler';

try {
  const result = await s3Client.send(command);
} catch (error) {
  await handleS3Error(error, reply, req.log);
}
```

**Features**:

- Extracts HTTP status codes from S3ServiceException
- Sanitizes errors before logging (prevents credential leakage)
- Returns consistent error response format
- Logs with appropriate severity levels

### 5. Security-First Design

**Input Validation**:

- Fastify JSON schemas for all POST/PUT endpoints
- Bucket name validation (AWS-compliant)
- Object key validation and decoding
- Path traversal prevention

**Credential Protection**:

- `sanitizeErrorForLogging()` masks credentials in logs
- `attachmentDisposition()` and `sanitizeFileName()` prevent header injection in download names
- Rate limiting on authentication and expensive operations

**Authentication**:

- Optional JWT-based authentication
- One-time tickets for SSE connections
- Timing-safe credential comparison

## Project Structure

```
backend/
├── src/
│   ├── routes/api/           # Auto-loaded API routes
│   │   ├── auth/             # Authentication (info, login, logout, me, sse-ticket)
│   │   ├── buckets/          # Bucket operations (list, create, delete)
│   │   ├── objects/          # Object operations (upload, download, list, delete, view)
│   │   ├── notifications/    # Bucket notification management (webhooks)
│   │   ├── transfer/         # Transfer operations (create, progress, cancel, cleanup)
│   │   ├── settings/         # Configuration (S3, HuggingFace, proxy, limits)
│   │   ├── local/            # Local storage operations
│   │   └── disclaimer/       # Application metadata
│   │
│   ├── plugins/              # Fastify plugins
│   │   └── auth.ts           # Authentication middleware
│   │
│   ├── utils/                # Utilities
│   │   ├── config.ts         # Configuration management
│   │   ├── errorHandler.ts   # Centralized error handling
│   │   ├── validation.ts     # Input validation
│   │   ├── sanitization.ts   # Filename sanitization
│   │   ├── errorLogging.ts   # Error sanitization
│   │   ├── rateLimit.ts      # Rate limiting
│   │   ├── httpStatus.ts     # HTTP status constants
│   │   ├── transferQueue.ts  # Transfer job management
│   │   ├── sseTickets.ts     # SSE ticket generation
│   │   ├── rgwNotifications.ts # Bucket notifications through RGW
│   │   ├── notificationMigration.ts # Import of the former notification file
│   │   └── ...               # Other utilities
│   │
│   ├── types.ts              # TypeScript type definitions
│   ├── schemas/              # Fastify JSON schemas
│   ├── app.ts                # Fastify app initialization
│   └── server.ts             # Server entry point
│
├── dist/                     # Compiled JavaScript
├── tsconfig.json             # TypeScript config (dev + test)
└── tsconfig.prod.json        # Production config (excludes tests)
```

## Route Organization

Routes are organized under `/api/*` and auto-loaded from `src/routes/api/`:

### Authentication Routes (`/api/auth`)

- `GET /info` - Check if authentication is enabled (public)
- `POST /login` - Authenticate and get JWT token (public, rate-limited)
- `POST /logout` - Clear authentication cookie
- `GET /me` - Get current user info
- `POST /sse-ticket` - Generate one-time SSE ticket (rate-limited)

### Bucket Routes (`/api/buckets`)

- `GET /` - List all accessible buckets
- `POST /` - Create a new bucket
- `DELETE /:bucketName` - Delete a bucket

### Object Routes (`/api/objects`)

- `GET /:bucketName` - List objects in bucket with pagination
- `GET /:bucketName/:encodedKey` - List objects with prefix
- `POST /upload/:bucketName/:encodedKey` - Upload object (streaming)
- `GET /download/:bucketName/:encodedKey` - Download object (streaming)
- `DELETE /:bucketName/:encodedKey` - Delete object or folder
- `GET /view/:bucketName/:encodedKey` - View object metadata and content preview
- `POST /huggingface-import` - Import model from HuggingFace

### Notification Routes (`/api/notifications`)

- `GET /:bucketName` - Get the notification rules of a bucket, with a revision
- `PUT /:bucketName` - Replace the editable rules of a bucket
- `DELETE /:bucketName/:notificationId` - Remove a single rule
- `POST /test-endpoint` - Test an HTTP endpoint by sending a sample S3 event

See [Bucket Notifications](#bucket-notifications).

### Transfer Routes (`/api/transfer`)

- `POST /` - Create transfer job
- `GET /progress/:jobId` - SSE endpoint for transfer progress (requires ticket)
- `DELETE /:jobId` - Cancel transfer job
- `POST /:jobId/cleanup` - Delete the files a cancelled job added
- `POST /check-conflicts` - Check for destination conflicts

### Settings Routes (`/api/settings`)

- `GET /s3` - Get S3 configuration
- `PUT /s3` - Update S3 configuration
- `POST /test-s3` - Test S3 connection
- `GET /huggingface` - Get HuggingFace token
- `PUT /huggingface` - Update HuggingFace token
- `POST /test-huggingface` - Test HuggingFace connection
- `GET /proxy` - Get proxy configuration
- `PUT /proxy` - Update proxy configuration
- `POST /test-proxy` - Test proxy connection
- `GET /max-concurrent-transfers` - Get concurrency limit
- `PUT /max-concurrent-transfers` - Update concurrency limit
- `GET /max-files-per-page` - Get pagination limit
- `PUT /max-files-per-page` - Update pagination limit

### Local Storage Routes (`/api/local`)

- `GET /locations` - List available storage locations
- `GET /files/:locationId/*` - List files at path
- `POST /upload/:locationId/*` - Upload file (streaming)
- `GET /download/:locationId/*` - Download file (streaming)
- `DELETE /:locationId/*` - Delete file or directory
- `GET /view/:locationId/*` - View file metadata and content preview
- `POST /create-directory/:locationId/*` - Create directory

## URL Parameter Handling

**Bucket Names (NOT encoded)**:

- Validated to URL-safe `[a-z0-9-]` via `validateBucketName()`
- Enables human-readable URLs like `/api/buckets/my-bucket`
- Fastify automatically decodes URL parameters

**Object Keys and Paths (Base64-encoded)**:

- Decoded using `validateAndDecodePrefix()` or `base64Decode()`
- Handles slashes, spaces, and special characters safely
- Prevents path traversal attacks (`..\..` sequences rejected)

**Rationale**: Strict bucket name validation eliminates need for URL encoding while maintaining security. This provides human-readable URLs and is consistent with frontend's locationId pattern.

## Configuration Management

### Environment Variables

**S3 Configuration**:

- `AWS_S3_ENDPOINT` - S3 endpoint URL (default: `http://localhost:7480`)
- `AWS_ACCESS_KEY_ID` - S3 access key (default: `s4admin`)
- `AWS_SECRET_ACCESS_KEY` - S3 secret key (default: `s4secret`)
- `AWS_DEFAULT_REGION` - AWS region (default: `us-east-1`)

**Authentication**:

- `UI_USERNAME` - UI login username (enables auth when both set)
- `UI_PASSWORD` - UI login password (enables auth when both set)
- `JWT_SECRET` - JWT signing secret (auto-generated if not set)
- `JWT_EXPIRATION_HOURS` - JWT token expiration (default: `8`)
- `SSE_TICKET_TTL_SECONDS` - SSE ticket TTL (default: `60`)

**Performance**:

- `MAX_CONCURRENT_TRANSFERS` - Concurrent transfer limit (default: `2`)
- `MAX_FILE_SIZE_GB` - Maximum upload size in GB (default: `20`)

**Proxy**:

- `HTTP_PROXY` - HTTP proxy URL
- `HTTPS_PROXY` - HTTPS proxy URL
- `NO_PROXY` - Hosts reached without the proxy (loopback addresses always are)

**CORS**:

- `ALLOWED_ORIGINS` - Comma-separated allowed origins (default: any origin)

**Local Storage**:

- `LOCAL_STORAGE_PATHS` - Comma-separated storage paths (default: disabled)

### Runtime Configuration

Configuration can be updated via `/api/settings` endpoints:

**Dynamic Updates**:

- S3 credentials and endpoint
- HuggingFace token
- Proxy settings
- Concurrency limits
- Pagination limits

**Persistence**: Runtime configuration updates are ephemeral (lost on restart). For production, use environment variables or persistent configuration store.

## Authentication & Authorization

### Authentication Modes

**Disabled Mode** (Development):

- Set when `UI_USERNAME` and `UI_PASSWORD` are not configured
- All API endpoints accessible without authentication

**Enabled Mode** (Production):

- Activated when both `UI_USERNAME` and `UI_PASSWORD` are set
- JWT token-based authentication required
- Token expiration: 8 hours (configurable via `JWT_EXPIRATION_HOURS`)

### JWT Token Flow

1. Client calls `POST /api/auth/login` with credentials
2. Backend validates using timing-safe comparison
3. Backend signs JWT token with user payload
4. Token stored in browser sessionStorage and HttpOnly cookie
5. Client includes token in `Authorization: Bearer <token>` header
6. Backend verifies token on protected routes via global auth hook

### SSE Authentication

**Problem**: EventSource API cannot set custom headers, requiring query parameter auth. JWT tokens in URLs are insecure (logged by proxies, servers, browsers).

**Solution**: One-time tickets for SSE connections.

**Flow**:

1. Client requests ticket: `POST /api/auth/sse-ticket` with resource info
2. Backend generates 256-bit random token with 60s TTL
3. Backend stores ticket with resource scope and user info
4. Client creates EventSource with ticket in query: `?ticket=...`
5. Backend validates ticket, consumes it (single-use), removes from cache
6. SSE connection streams progress events

**Security**:

- 60-second TTL (vs 8-hour JWT)
- Single-use (deleted after validation)
- Resource-scoped (tied to specific transfer/upload)
- Rate-limited (20 tickets per minute)

### Authorization

**Current Implementation**: Single admin user with full access.

**Future Enhancements**:

- Multi-user support
- Role-based access control (RBAC)
- Resource-level permissions
- OAuth2/OIDC integration

## Rate Limiting

**Implementation**: In-memory Map with periodic cleanup.

**Rate Limits**:

- Login: 5 attempts per minute per IP
- SSE tickets: 20 requests per minute per IP
- Contains search: 5 requests per minute per IP
- Local upload: 1000 requests per minute per IP

**Limitations**:

- State lost on restart (acceptable for single-replica deployment)
- Not shared across replicas (S4 is designed for single-replica deployment)

## Streaming Implementation

### Upload Flow

```typescript
import { Upload } from '@aws-sdk/lib-storage';

const upload = new Upload({
  client: s3Client,
  params: {
    Bucket: bucketName,
    Key: objectKey,
    Body: readableStream,
  },
});

upload.on('httpUploadProgress', (progress) => {
  // Emit progress via SSE
  emitProgress(progress.loaded, progress.total);
});

await upload.done();
```

### Download Flow

```typescript
const command = new GetObjectCommand({
  Bucket: bucketName,
  Key: objectKey,
});

const response = await s3Client.send(command);
reply.type(response.ContentType || 'application/octet-stream');
reply.send(response.Body); // Stream to client
```

### Transfer Flow

```typescript
// S3 → Local
const getCommand = new GetObjectCommand({ Bucket, Key });
const { Body } = await s3Client.send(getCommand);
await pipeline(Body, createWriteStream(localPath));

// Local → S3
const readStream = createReadStream(localPath);
const upload = new Upload({
  client: s3Client,
  params: { Bucket, Key, Body: readStream },
});
await upload.done();
```

## Error Handling

### Centralized Error Handlers

**S3 Errors**:

```typescript
async function handleS3Error(error: any, reply: FastifyReply, logger?: FastifyBaseLogger): Promise<void> {
  if (error instanceof S3ServiceException) {
    const statusCode = error.$metadata?.httpStatusCode || 500;
    const sanitizedError = sanitizeErrorForLogging(error);
    logger?.error(sanitizedError, 'S3 operation failed');

    reply.code(statusCode).send({
      error: error.name,
      message: error.message,
    });
  } else {
    await handleError(error, reply, 500, logger);
  }
}
```

**Generic Errors**:

```typescript
async function handleError(
  error: any,
  reply: FastifyReply,
  statusCode: number = 500,
  logger?: FastifyBaseLogger,
): Promise<void> {
  const sanitizedError = sanitizeErrorForLogging(error);
  logger?.error(sanitizedError, 'Operation failed');

  reply.code(statusCode).send({
    error: error.name || 'Error',
    message: error.message || 'An error occurred',
  });
}
```

### Error Sanitization

**Prevents credential leakage** in logs and responses:

```typescript
function sanitizeErrorForLogging(error: any): any {
  const errorStr = JSON.stringify(error);
  const sensitivePatterns = [
    /accessKeyId['":\s]+[^'"\s]+/gi,
    /secretAccessKey['":\s]+[^'"\s]+/gi,
    /password['":\s]+[^'"\s]+/gi,
    /token['":\s]+[^'"\s]+/gi,
  ];

  let sanitized = errorStr;
  sensitivePatterns.forEach((pattern) => {
    sanitized = sanitized.replace(pattern, '[REDACTED]');
  });

  return JSON.parse(sanitized);
}
```

## Testing

### Testing Stack

- **Framework**: Jest
- **S3 Mocking**: aws-sdk-client-mock
- **HTTP Testing**: fastify.inject() (no server required)
- **Coverage**: 387/414 tests passing (93%)

### Testing Patterns

**Route Testing**:

```typescript
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';

const s3Mock = mockClient(S3Client);

beforeEach(() => {
  s3Mock.reset();
});

test('GET /api/buckets returns bucket list', async () => {
  s3Mock.on(ListBucketsCommand).resolves({
    Buckets: [{ Name: 'test-bucket' }],
  });

  const response = await app.inject({
    method: 'GET',
    url: '/api/buckets',
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().buckets).toHaveLength(1);
});
```

**Error Testing**:

```typescript
test('handles S3 errors correctly', async () => {
  s3Mock.on(GetObjectCommand).rejects({
    name: 'NoSuchKey',
    message: 'The specified key does not exist',
    $metadata: { httpStatusCode: 404 },
  });

  const response = await app.inject({
    method: 'GET',
    url: '/api/objects/download/bucket/key',
  });

  expect(response.statusCode).toBe(404);
});
```

## Performance Considerations

### Memory Usage

- Base: ~200MB (Node.js + Fastify)
- Streaming buffer: ~50MB per concurrent operation
- No file size limits (disk-bound, not memory-bound)

### Concurrency Control

```typescript
import pLimit from 'p-limit';

const limit = pLimit(getMaxConcurrentTransfers());

// Queue transfers with concurrency limit
const results = await Promise.all(files.map((file) => limit(() => transferFile(file))));
```

### Caching

**Not Implemented**: All operations query S3 directly. This is intentional to ensure data consistency in a single-replica deployment.

## Known Limitations

1. **Single Admin User** - No multi-user support or RBAC
2. **Ephemeral Configuration** - Runtime updates not persisted
3. **In-Memory Rate Limiting** - Not suitable for multi-replica deployments
4. **No Audit Trail** - Console logging only (not compliant)
5. **Limited Error Recovery** - Basic retry logic for network operations
6. **No Database** - All state from S3/environment

## Production Considerations

See [Production Readiness](../deployment/production-readiness.md) for complete deployment checklist.

**Critical Items**:

- Implement persistent audit logging
- Add monitoring and observability (APM, tracing)
- Configure shared JWT secret if scaling beyond single replica
- Enable HTTPS at ingress/load balancer
- Review and tighten CORS configuration

## Bucket Notifications

RGW stores the rules and delivers the events. The backend keeps no state of its own and only translates between its API and the S3 and SNS APIs (`utils/rgwNotifications.ts`). `config.ts` builds the SNS client from the same settings as the S3 client, and `isLocalRgwEndpoint` refuses external servers before any request.

```
UI / REST API ──> backend ──> CreateTopic, GetTopicAttributes ──┐
                         └──> Get/PutBucketNotificationConfiguration,
                              DELETE ?notification=<id> ────────┼──> RGW ──> webhook
aws sns, aws s3api ─────────────────────────────────────────────┘
```

Behavior of RGW that the module works around. Keep it in mind when changing it:

- **PUT merges** by (rule ID, topic). An edit that keeps its topic is overwritten in place; a change of topic needs a delete first.
- **`DELETE ?notification=` with an empty ID removes every rule.** The SDK has no command for this extension, so a signed GET is rewritten. It is deliberately not built on `DeleteBucket`.
- **An empty configuration clears everything.**
- **A rule holds a copy of its topic's settings**, taken at PUT. `GetTopicAttributes` can differ from what a rule does.
- **Concurrent writes to a bucket are lost** with a 200 response. Writes are serialized per bucket in one process (another reason for a single replica), and the result is re-read.
- **The SDK drops metadata and tag filters.** The raw XML is captured, and such rules are read-only and never sent back.
- **Rule space per bucket is small** (ext4), so topic names and IDs are short, and a save that does not fit is retried after removing the replaced rules.
- **Endpoints are normalized** (percent-encoded, including `@` after the host, which RGW takes for a password).

Topics named `s4-<hash of certificate setting and URL>` are shared between buckets and never deleted. A save is not atomic: on failure the previous rules are restored, and lost ones are logged. The `revision` covers both the configuration and the topics.

`utils/notificationMigration.ts` imports `notifications.json` of older versions after the server has started (see [upgrading](../operations/migration-notifications.md)).

Unit tests use a fake RGW server (`__tests__/utils/fakeRgw.ts`), because mocking `send()` would skip the middleware. The integration tests run against the real image, see [Testing](../development/testing.md#integration-tests).

## Further Reading

- **[API Reference](../api/README.md)** - Complete API documentation
- **[Frontend Architecture](frontend.md)** - React application structure
- **[Container Architecture](container.md)** - Base image, process supervision, and data layout
- **[Development Guide](../development/backend.md)** - Backend development workflow
- **[Production Readiness](../deployment/production-readiness.md)** - Deployment checklist

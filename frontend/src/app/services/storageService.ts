import apiClient, { getAuthToken } from '@app/utils/apiClient';
import config from '@app/config';
import { base64Encode } from '@app/utils/encoding';
import { AxiosProgressEvent, AxiosRequestConfig } from 'axios';

/**
 * Storage type discriminator
 */
export type StorageType = 's3' | 'local';

/**
 * S3 Bucket interface from API response
 */
interface S3Bucket {
  Name: string;
  Region?: string;
  CreationDate?: string;
}

/**
 * S3 Object interface from API response
 */
interface S3Object {
  Key: string;
  Size: number;
  LastModified?: string;
}

/**
 * S3 CommonPrefix interface from API response
 */
interface S3CommonPrefix {
  Prefix: string;
}

/**
 * Local file interface from API response
 */
interface LocalFile {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size?: number;
  modified?: string;
  target?: string;
  targetType?: 'file' | 'directory'; // What a link leads to, if that is within the location
}

/**
 * Local storage location interface from API response
 */
interface LocalStorageLocationResponse {
  id: string;
  name: string;
  available: boolean;
  path?: string;
}

/**
 * Unified storage location interface
 */
export interface StorageLocation {
  id: string; // "local-0", "local-1", or S3 bucket name
  name: string; // Display name
  type: StorageType;
  available: boolean; // false if directory missing/inaccessible
  // S3-specific
  region?: string;
  // Local-specific
  path?: string;
}

/**
 * Unified file entry interface
 */
export interface FileEntry {
  name: string;
  path: string; // Relative to location root
  type: 'file' | 'directory' | 'symlink';
  size?: number;
  modified?: Date;
  target?: string; // Symlink target
  isLink?: boolean; // A link to a folder, which has type 'directory'
}

/**
 * Transfer conflict information
 */
export interface TransferConflict {
  path: string;
  existingSize?: number;
  existingModified?: Date;
}

/**
 * Represents an item (file or directory) to be transferred
 */
export interface TransferItem {
  path: string; // Relative path from source.path
  type: 'file' | 'directory';
}

/** Links in the selected folders that are not copied, by reason */
export type SkippedLinks = Partial<Record<'folder' | 'broken' | 'loop' | 'outside' | 'unreadable', number>>;

/**
 * Conflict check response with new fields
 */
export interface ConflictCheckResponse {
  skippedLinks?: SkippedLinks;
  conflicts: string[];
  nonConflicting: string[]; // Changed to required
  warning?: {
    type: 'large_folder';
    fileCount: number;
    totalSize: number;
    message: string;
  };
}

/**
 * Transfer request payload
 */
export interface TransferRequest {
  source: {
    type: StorageType;
    locationId: string;
    path: string;
  };
  destination: {
    type: StorageType;
    locationId: string;
    path: string;
  };
  items: TransferItem[]; // CHANGED from 'files: string[]'
  conflictResolution: 'overwrite' | 'skip' | 'rename';
}

/**
 * Transfer response with job tracking
 */
export interface TransferResponse {
  jobId: string;
  sseUrl: string;
}

/**
 * Status of a persisted transfer history entry
 */
export type TransferHistoryStatus = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled';

/**
 * A file that failed inside a recorded transfer job
 */
export interface TransferHistoryFile {
  sourcePath: string;
  destinationPath: string;
  size: number;
  error?: string;
}

/**
 * Persisted transfer history entry as returned by the API
 */
export interface TransferHistoryJob {
  jobId: string;
  type: string;
  status: TransferHistoryStatus;
  metadata?: Record<string, unknown>;
  progress: {
    totalFiles: number;
    completedFiles: number;
    failedFiles: number;
    totalBytes: number;
    loadedBytes: number;
    percentage: number;
  };
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  files?: TransferHistoryFile[];
}

export interface TransferJobsQuery {
  limit?: number;
  offset?: number;
  type?: string;
  status?: string;
}

export interface TransferJobsResponse {
  jobs: TransferHistoryJob[];
  total: number;
}

/**
 * Result from getLocations() with status information
 */
export interface LocationsWithStatus {
  /** Combined list of S3 and local storage locations */
  locations: StorageLocation[];
  /** S3 connection status */
  s3Status: {
    /** Whether S3 API call succeeded */
    success: boolean;
    /** Error message if S3 call failed */
    error?: string;
  };
  /** Local storage status */
  localStatus: {
    /** Whether local storage API call succeeded */
    success: boolean;
    /** Error message if local call failed */
    error?: string;
  };
}

/**
 * A success status alone does not show that a file was stored: a request that reaches no
 * API route can be answered with a web page, by S4 or by a proxy in front of it.
 */
function assertUploaded(confirmed: boolean): void {
  if (!confirmed) {
    throw new Error('Unexpected response from the server: the file may not have been stored');
  }
}

/**
 * Unified Storage Service
 *
 * Provides a consistent API for both S3 and local storage operations,
 * abstracting the underlying differences between storage types.
 */
class StorageService {
  /**
   * Cache for storage locations
   * Indefinite cache since locations can't change without container restart
   */
  private locationsCache: StorageLocation[] | null = null;

  /**
   * Get all storage locations (S3 + local)
   * Uses indefinite cache - locations only fetched once until manual refresh
   * Gracefully handles failures - if one storage type fails, returns the other
   * Returns status information to enable contextual error messages
   */
  async getLocations(): Promise<LocationsWithStatus> {
    // Return cached locations if available
    // When returning from cache, we don't have fresh status information
    // but the presence of cache implies previous successful fetches
    if (this.locationsCache !== null) {
      return {
        locations: this.locationsCache,
        s3Status: { success: true },
        localStatus: { success: true },
      };
    }

    // Fetch and cache locations
    // Use allSettled to handle failures independently
    const results = await Promise.allSettled([apiClient.get(`/buckets`), apiClient.get(`/local/locations`)]);

    const [s3Result, localResult] = results;

    // Process S3 locations (gracefully handle failure)
    const s3Locations: StorageLocation[] =
      s3Result.status === 'fulfilled'
        ? s3Result.value.data.buckets.map((bucket: S3Bucket) => ({
            id: bucket.Name,
            name: bucket.Name,
            type: 's3' as const,
            available: true,
            region: bucket.Region,
          }))
        : [];

    // Log S3 errors but don't fail
    if (s3Result.status === 'rejected') {
      console.warn('S3 storage unavailable:', s3Result.reason?.message || s3Result.reason);
    }

    // Process local locations (gracefully handle failure)
    const localLocations: StorageLocation[] =
      localResult.status === 'fulfilled'
        ? localResult.value.data.locations.map((loc: LocalStorageLocationResponse) => ({
            id: loc.id,
            name: loc.name,
            type: 'local' as const,
            available: loc.available,
            path: loc.path,
          }))
        : [];

    // Log local storage errors but don't fail
    if (localResult.status === 'rejected') {
      const error = localResult.reason;
      console.warn('Local storage unavailable:', {
        message: error?.message || 'Unknown error',
        status: error?.response?.status,
        statusText: error?.response?.statusText,
        errorDetails: error?.response?.data,
        url: error?.config?.url,
      });

      // Provide specific guidance based on error type
      if (error?.response?.status === 404) {
        console.warn('Local storage API endpoint not found. The backend may not have local storage enabled.');
      } else if (error?.response?.status === 403 || error?.response?.status === 401) {
        console.warn('Local storage API access denied. Check authentication/authorization configuration.');
      } else if (error?.code === 'ERR_NETWORK' || error?.code === 'ECONNREFUSED') {
        console.warn('Cannot connect to backend server. Check if backend is running.');
      }
    }

    // If both failed, warn user
    if (s3Locations.length === 0 && localLocations.length === 0) {
      console.error('All storage sources failed to load');
      // Return empty array instead of throwing - components will handle empty state
    }

    // Cache the locations (but not status - status may change)
    this.locationsCache = [...s3Locations, ...localLocations];

    // Return locations with status information
    return {
      locations: this.locationsCache,
      s3Status: {
        success: s3Result.status === 'fulfilled',
        error: s3Result.status === 'rejected' ? s3Result.reason?.message || 'S3 connection failed' : undefined,
      },
      localStatus: {
        success: localResult.status === 'fulfilled',
        error:
          localResult.status === 'rejected' ? localResult.reason?.message || 'Local storage unavailable' : undefined,
      },
    };
  }

  /**
   * Force refresh storage locations
   * Clears cache and fetches fresh data from backend
   * Use this after bucket create/delete or when user manually refreshes
   */
  async refreshLocations(): Promise<StorageLocation[]> {
    this.locationsCache = null;
    const { locations } = await this.getLocations();
    return locations;
  }

  /**
   * List files at location with storage-specific pagination
   *
   * For S3: Uses continuationToken + maxKeys (AWS S3 standard pagination)
   * For local storage: Uses limit + offset (SQL-style pagination)
   *
   * @param locationId - Storage location ID
   * @param path - Path within the location
   * @param options - Pagination options (storage-type specific)
   *   - For S3: { continuationToken, maxKeys }
   *   - For local: { limit, offset }
   */
  async listFiles(
    locationId: string,
    path: string = '',
    options?: {
      // S3 pagination (AWS standard)
      continuationToken?: string;
      maxKeys?: number;
      // Local storage pagination (SQL-style)
      limit?: number;
      offset?: number;
      // Search parameters (both S3 and local)
      q?: string;
      mode?: 'startsWith' | 'contains';
    },
  ): Promise<{
    files: FileEntry[];
    totalCount?: number;
    // S3-specific pagination fields
    nextContinuationToken?: string | null;
    isTruncated?: boolean;
  }> {
    const location = await this.getLocation(locationId);

    try {
      if (location.type === 's3') {
        // S3 uses continuationToken + maxKeys pagination
        // Prefix must be base64-encoded and in URL path to match backend route
        const url = path ? `/objects/${locationId}/${base64Encode(path)}` : `/objects/${locationId}`;

        const response = await apiClient.get(url, {
          params: {
            continuationToken: options?.continuationToken,
            maxKeys: options?.maxKeys,
            q: options?.q,
            mode: options?.mode,
          },
        });

        // Normalize both objects (files) and prefixes (folders)
        // A folder's marker object (key "name/") is listed inside the folder. It is the folder itself:
        // shown as a subfolder, its delete button would delete the folder the user is in
        const objects = response.data.objects?.filter((o: S3Object) => !(path.endsWith('/') && o.Key === path));
        const objectFiles = objects?.map(this.normalizeS3Object) || [];
        const prefixDirs = response.data.prefixes?.map(this.normalizeS3Prefix) || [];

        return {
          files: [...prefixDirs, ...objectFiles], // Folders first, then files
          totalCount: prefixDirs.length + objectFiles.length,
          nextContinuationToken: response.data.nextContinuationToken || null,
          isTruncated: response.data.isTruncated || false,
        };
      } else {
        // Local storage uses limit + offset pagination
        // Local storage requires base64-encoded paths
        const encodedPath = path ? base64Encode(path) : '';
        const response = await apiClient.get(`/local/files/${locationId}/${encodedPath}`, {
          params: {
            limit: options?.limit,
            offset: options?.offset,
            q: options?.q,
            mode: options?.mode,
          },
        });

        return {
          files: response.data.files?.map(this.normalizeLocalFile) || [],
          totalCount: response.data.totalCount || response.data.files?.length || 0,
        };
      }
    } catch (error) {
      console.error(`Failed to list files for location ${locationId}:`, error);
      throw error;
    }
  }

  /**
   * Upload file with optional progress tracking
   */
  async uploadFile(
    locationId: string,
    path: string,
    file: File,
    options?: {
      onProgress?: (percentCompleted: number) => void;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const location = await this.getLocation(locationId);
    const formData = new FormData();
    formData.append('file', file);

    try {
      const axiosConfig: AxiosRequestConfig = {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
        signal: options?.signal,
      };

      // Add progress tracking if callback provided
      if (options?.onProgress) {
        axiosConfig.onUploadProgress = (progressEvent: AxiosProgressEvent) => {
          const percentCompleted = Math.round(
            (progressEvent.loaded * 100) / (progressEvent.total || progressEvent.loaded),
          );
          options.onProgress!(percentCompleted);
        };
      }

      if (location.type === 's3') {
        // S3 requires encoded path to match backend route: /objects/upload/:bucketName/:encodedKey
        const encodedPath = base64Encode(path);
        const response = await apiClient.post(`/objects/upload/${locationId}/${encodedPath}`, formData, axiosConfig);
        assertUploaded(typeof response.data?.message === 'string');
      } else {
        // Local storage requires base64-encoded paths
        const encodedPath = base64Encode(path);
        const response = await apiClient.post(`/local/files/${locationId}/${encodedPath}`, formData, axiosConfig);
        assertUploaded(response.data?.uploaded === true);
      }
    } catch (error) {
      console.error(`Failed to upload file to ${locationId}/${path}:`, error);
      throw error;
    }
  }

  /**
   * Download file
   * Uses full URL and includes auth token as query parameter for browser redirect
   */
  async downloadFile(locationId: string, path: string): Promise<void> {
    const location = await this.getLocation(locationId);

    const relativePath =
      location.type === 's3'
        ? `/objects/download/${locationId}/${base64Encode(path)}`
        : `/local/download/${locationId}/${base64Encode(path)}`;

    // Build full URL with optional auth token for direct browser download
    const token = getAuthToken();
    const url = token
      ? `${config.backend_api_url}${relativePath}?token=${encodeURIComponent(token)}`
      : `${config.backend_api_url}${relativePath}`;

    // Trigger browser download
    window.location.href = url;
  }

  /**
   * Delete file or directory
   */
  async deleteFile(locationId: string, path: string): Promise<void> {
    const location = await this.getLocation(locationId);

    try {
      if (location.type === 's3') {
        // S3 requires base64-encoded paths
        await apiClient.delete(`/objects/${locationId}/${base64Encode(path)}`);
      } else {
        // Local storage requires base64-encoded paths
        const encodedPath = base64Encode(path);
        await apiClient.delete(`/local/files/${locationId}/${encodedPath}`);
      }
    } catch (error) {
      console.error(`Failed to delete ${locationId}/${path}:`, error);
      throw error;
    }
  }

  /**
   * Create directory
   */
  async createDirectory(locationId: string, path: string): Promise<void> {
    const location = await this.getLocation(locationId);

    try {
      if (location.type === 's3') {
        // S3 folders are virtual - create a .s3keep marker file
        // This approach works reliably across all S3-compatible systems
        const formData = new FormData();
        const emptyFile = new File([''], '.s3keep');
        formData.append('file', emptyFile);
        const encodedKey = base64Encode(`${path}/.s3keep`);
        const response = await apiClient.post(`/objects/upload/${locationId}/${encodedKey}`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        assertUploaded(typeof response.data?.message === 'string');
      } else {
        // Local storage requires base64-encoded paths
        const encodedPath = base64Encode(path);
        await apiClient.post(`/local/directories/${locationId}/${encodedPath}`);
      }
    } catch (error) {
      console.error(`Failed to create directory ${locationId}/${path}:`, error);
      throw error;
    }
  }

  /**
   * Conflict check response with new fields
   */
  async checkConflicts(
    sourceLocationId: string,
    sourcePath: string,
    items: TransferItem[],
    destLocationId: string,
    destPath: string,
  ): Promise<ConflictCheckResponse> {
    try {
      const response = await apiClient.post(`/transfer/check-conflicts`, {
        source: {
          type: await this.getStorageType(sourceLocationId),
          locationId: sourceLocationId,
          path: sourcePath,
        },
        destination: {
          type: await this.getStorageType(destLocationId),
          locationId: destLocationId,
          path: destPath,
        },
        items,
      });

      return response.data;
    } catch (error) {
      console.error('Failed to check conflicts:', error);
      throw error;
    }
  }

  /**
   * Helper method to get storage type
   */
  private async getStorageType(locationId: string): Promise<StorageType> {
    const location = await this.getLocation(locationId);
    return location.type;
  }

  /**
   * Initiate cross-storage transfer
   */
  async initiateTransfer(request: TransferRequest): Promise<TransferResponse> {
    try {
      const response = await apiClient.post(`/transfer`, request);
      return response.data;
    } catch (error) {
      console.error('Failed to initiate transfer:', error);
      throw error;
    }
  }

  /**
   * Cancel transfer
   */
  async cancelTransfer(jobId: string): Promise<void> {
    try {
      await apiClient.delete(`/transfer/${jobId}`);
    } catch (error) {
      console.error(`Failed to cancel transfer ${jobId}:`, error);
      throw error;
    }
  }

  /**
   * List persisted transfer history merged with live jobs
   */
  async getTransferJobs(query: TransferJobsQuery = {}): Promise<TransferJobsResponse> {
    try {
      const response = await apiClient.get('/transfer/jobs', { params: query });
      return response.data;
    } catch (error) {
      console.error('Failed to load transfer history:', error);
      throw error;
    }
  }

  /**
   * Get one transfer history entry
   */
  async getTransferJob(jobId: string): Promise<TransferHistoryJob> {
    try {
      const response = await apiClient.get(`/transfer/jobs/${encodeURIComponent(jobId)}`);
      return response.data;
    } catch (error) {
      console.error(`Failed to load transfer job ${jobId}:`, error);
      throw error;
    }
  }

  /**
   * Helper: Get single location by ID
   */
  private async getLocation(locationId: string): Promise<StorageLocation> {
    const { locations } = await this.getLocations();
    const location = locations.find((loc) => loc.id === locationId);

    if (!location) {
      throw new Error(`Location not found: ${locationId}`);
    }

    return location;
  }

  /**
   * Helper: Normalize S3 object to FileEntry
   */
  private normalizeS3Object(obj: S3Object): FileEntry {
    // For directories (ending with /), strip the trailing slash before extracting name
    const key = obj.Key.endsWith('/') ? obj.Key.slice(0, -1) : obj.Key;
    const name = key.split('/').pop() || key;

    return {
      name,
      path: obj.Key,
      type: obj.Key.endsWith('/') ? 'directory' : 'file',
      size: obj.Size,
      modified: obj.LastModified ? new Date(obj.LastModified) : undefined,
    };
  }

  /**
   * Helper: Normalize S3 prefix to FileEntry (for folders)
   */
  private normalizeS3Prefix(prefix: S3CommonPrefix): FileEntry {
    // CommonPrefixes from S3 look like: { Prefix: "folder/" }
    const path = prefix.Prefix;
    const key = path.endsWith('/') ? path.slice(0, -1) : path;
    const name = key.split('/').pop() || key;

    return {
      name,
      path: path, // Keep trailing slash to indicate directory
      type: 'directory',
      // S3 prefixes don't have size or modified date
    };
  }

  /**
   * Helper: Normalize local file to FileEntry
   */
  private normalizeLocalFile(file: LocalFile): FileEntry {
    return {
      name: file.name,
      path: file.path,
      // A link to a folder is opened, transferred and deleted like a folder
      type: file.targetType === 'directory' ? 'directory' : file.type,
      size: file.size,
      modified: file.modified ? new Date(file.modified) : undefined,
      target: file.target,
      ...(file.type === 'symlink' && file.targetType === 'directory' && { isLink: true }),
    };
  }
}

// Export singleton instance
export const storageService = new StorageService();

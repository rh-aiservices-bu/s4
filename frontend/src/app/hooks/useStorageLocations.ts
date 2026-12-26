import { useCallback, useEffect, useState } from 'react';
// Not useTranslation: its t changes with the language, and the locations would be loaded again
import i18n from 'i18next';
import { StorageLocation, storageService } from '@app/services/storageService';
import { LocationFailures, locationFailures } from '@app/utils/locationFailures';
import { notifyError, notifyWarning } from '@app/utils/notifications';

const warn = (status: 'notConfigured' | 's3Failed' | 'noBuckets' | 'allUnavailable') =>
  notifyWarning(i18n.t(`storageStatus.${status}.title`), i18n.t(`storageStatus.${status}.message`));

/**
 * Options for useStorageLocations hook
 */
export interface UseStorageLocationsOptions {
  /**
   * When true, suppresses automatic notifications for storage status.
   * Use this when the caller handles notifications and UX themselves
   * (e.g., StorageRouteGuard which redirects and shows its own notification).
   */
  suppressNotifications?: boolean;
}

/**
 * Return type for useStorageLocations hook
 */
export interface UseStorageLocationsReturn {
  /** List of storage locations (S3 buckets and PVC mounts) */
  locations: StorageLocation[];
  /** Whether locations are currently being loaded */
  loading: boolean;
  /** Error message if loading failed */
  error: string | null;
  /** The sources that could not be loaded: the list is incomplete while there is one */
  failures: LocationFailures;
  /** Manually refresh storage locations from backend. Resolves to the sources that failed */
  refreshLocations: () => Promise<LocationFailures>;
}

/**
 * Custom hook to load and manage storage locations
 *
 * This hook consolidates the pattern of loading storage locations
 * from the backend, handling loading states, and emitting notifications
 * for warnings/errors.
 *
 * @returns Object with locations, loading state, error, and refresh function
 *
 * @example
 * ```tsx
 * const { locations, loading, error, refreshLocations } = useStorageLocations();
 *
 * if (loading) return <Spinner />;
 * if (error) return <Alert variant="danger">{error}</Alert>;
 *
 * return (
 *   <div>
 *     <Button onClick={refreshLocations}>Refresh</Button>
 *     {locations.map(loc => <div key={loc.id}>{loc.name}</div>)}
 *   </div>
 * );
 * ```
 */
export const useStorageLocations = (options: UseStorageLocationsOptions = {}): UseStorageLocationsReturn => {
  const { suppressNotifications = false } = options;
  const [locations, setLocations] = useState<StorageLocation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<LocationFailures>({});

  const loadLocations = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);

      // Get locations with status information
      const result = await storageService.getLocations();
      const { locations: locs, s3Status, localStatus } = result;
      setLocations(locs);
      const failed = locationFailures(result);
      setFailures(failed);

      // Only fire notifications if not suppressed
      if (!suppressNotifications) {
        // Determine appropriate warning message based on status
        const availableCount = locs.filter((l) => l.available).length;

        if (locs.length === 0) {
          // No storage locations at all
          if (!s3Status.success && !localStatus.success) {
            // Both failed
            warn('notConfigured');
          } else if (!s3Status.success) {
            // S3 failed, local might be empty
            warn('s3Failed');
          } else if (s3Status.success) {
            // S3 succeeded but returned no buckets
            warn('noBuckets');
          }
        } else if (availableCount === 0) {
          // Have locations but all unavailable
          warn('allUnavailable');
        }
      }
      return failed;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : i18n.t('storageStatus.loadFailed.message');
      setError(errorMsg);
      if (!suppressNotifications) {
        notifyError(i18n.t('storageStatus.loadFailed.title'), errorMsg);
      }
      return { s3: errorMsg };
    } finally {
      setLoading(false);
    }
  }, [suppressNotifications]);

  const refreshLocations = useCallback(async () => {
    await storageService.refreshLocations();
    return loadLocations();
  }, [loadLocations]);

  useEffect(() => {
    loadLocations();
  }, [loadLocations]);

  return { locations, loading, error, failures, refreshLocations };
};

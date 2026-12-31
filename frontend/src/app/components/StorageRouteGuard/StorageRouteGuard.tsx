import { useTranslation } from 'react-i18next';
import { hasFailures } from '@app/utils/locationFailures';
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Bullseye, PageSection, Spinner } from '@patternfly/react-core';
import { useStorageLocations } from '@app/hooks';
import { notifyWarning } from '@app/utils/notifications';
import StorageBrowser from '@app/components/StorageBrowser/StorageBrowser';
import { LocationsError } from './LocationsError';

/**
 * Route guard component for the Storage Browser route.
 *
 * This component consolidates storage availability checking and provides
 * smart redirect behavior:
 * - Shows a loading spinner while storage locations are being loaded
 * - Redirects to /buckets with a single notification when no storage is available
 * - Renders StorageBrowser when storage locations exist
 *
 * This prevents duplicate notifications that would occur when both
 * StorageBrowser and useStorageLocations independently check for storage.
 */
const StorageRouteGuard: React.FC = () => {
  const navigate = useNavigate();
  const { t } = useTranslation('buckets');
  const hasHandledRedirect = React.useRef(false);

  // Suppress notifications from hook - we handle them here
  const { locations, loading, failures, refreshLocations } = useStorageLocations({
    suppressNotifications: true,
  });

  React.useEffect(() => {
    if (hasHandledRedirect.current || loading) return;

    const availableLocations = locations.filter((l) => l.available);

    // After a failed load it is not known what storage there is: stay, and say so
    if (!hasFailures(failures) && availableLocations.length === 0) {
      hasHandledRedirect.current = true;

      // Single consolidated notification
      notifyWarning(t('translation:appFrame.noStorage'), t('translation:appFrame.noStorageMessage'));

      // Redirect to Storage Management
      navigate('/buckets', { replace: true });
    }
  }, [loading, locations, failures, navigate, t]);

  if (loading) {
    return (
      <Bullseye>
        <Spinner size="lg" aria-label={t('aria.loadingLocations')} />
      </Bullseye>
    );
  }

  const availableLocations = locations.filter((l) => l.available);
  if (availableLocations.length > 0) {
    return <StorageBrowser />;
  }

  if (hasFailures(failures)) {
    return (
      <PageSection hasBodyWrapper={false}>
        <LocationsError failures={failures} onRetry={() => void refreshLocations()} />
      </PageSection>
    );
  }

  // Redirecting - render nothing
  return null;
};

export default StorageRouteGuard;

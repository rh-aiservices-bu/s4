import React from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@app/components/AuthContext/AuthContext';
import Login from '@app/components/Login/Login';
import {
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Spinner,
} from '@patternfly/react-core';
import { ExclamationCircleIcon } from '@patternfly/react-icons';

// Pauses before the server is asked again without being told to
const RETRY_DELAYS_MS = [2000, 4000, 8000];

interface AuthGateProps {
  children: React.ReactNode;
}

/**
 * AuthGate component that controls access to the application
 * - Shows loading spinner while checking authentication
 * - Shows login page if auth is required and user is not authenticated
 * - Shows the app if authenticated or auth is disabled
 */
export const AuthGate: React.FC<AuthGateProps> = ({ children }) => {
  const { t } = useTranslation();
  const { isLoading, isAuthenticated, authMode, error, checkAuthStatus } = useAuth();
  const isUnreachable = !isLoading && error === 'connectionError';
  // State, so that the next pause starts also when a failure is so quick that nothing else changes
  const [retries, setRetries] = React.useState(0);

  React.useEffect(() => {
    if (!isLoading && !isUnreachable) setRetries(0);
    if (!isUnreachable || retries >= RETRY_DELAYS_MS.length) return;
    const timer = window.setTimeout(() => {
      setRetries(retries + 1);
      void checkAuthStatus();
    }, RETRY_DELAYS_MS[retries]);
    return () => window.clearTimeout(timer);
  }, [isLoading, isUnreachable, retries, checkAuthStatus]);

  // Show loading spinner while checking auth status
  if (isLoading) {
    return (
      <div className="auth-loading-center">
        <Spinner size="xl" aria-label={t('accessibility.loadingAuthentication')} />
      </div>
    );
  }

  // Whether a login is required is not known: neither the app nor the login page is shown
  if (isUnreachable) {
    return (
      <div className="auth-loading-center">
        <EmptyState
          headingLevel="h1"
          icon={ExclamationCircleIcon}
          titleText={t('serverUnreachable.title')}
          status="danger"
        >
          <EmptyStateBody>{t('serverUnreachable.message')}</EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" onClick={() => void checkAuthStatus()}>
                {t('serverUnreachable.retry')}
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      </div>
    );
  }

  // If auth is required and user is not authenticated, show login page ONLY
  if (authMode !== 'none' && !isAuthenticated) {
    return <Login />;
  }

  // User is authenticated or auth is disabled - render the app
  return <>{children}</>;
};

export default AuthGate;

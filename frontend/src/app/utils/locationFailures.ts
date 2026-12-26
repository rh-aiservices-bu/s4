import type { LocationsWithStatus } from '@app/services/storageService';

/** Why the list of locations is incomplete, per source */
export interface LocationFailures {
  s3?: string;
  local?: string;
}

export const locationFailures = ({ s3Status, localStatus }: LocationsWithStatus): LocationFailures => ({
  ...(s3Status && !s3Status.success && { s3: s3Status.error }),
  ...(localStatus && !localStatus.success && { local: localStatus.error }),
});

export const hasFailures = (failures?: LocationFailures): boolean => !!failures && Object.keys(failures).length > 0;

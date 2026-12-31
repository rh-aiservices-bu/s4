import { renderHook, waitFor } from '@testing-library/react';
import i18n from 'i18next';
import german from '../../../i18n/locales/de/translation.json';
import { useStorageLocations } from '@app/hooks';
import { storageService } from '@app/services/storageService';
import { notifyError, notifyWarning } from '@app/utils/notifications';

jest.mock('@app/services/storageService', () => ({ storageService: { getLocations: jest.fn() } }));
jest.mock('@app/utils/notifications', () => ({ notifyError: jest.fn(), notifyWarning: jest.fn() }));

const service = storageService as jest.Mocked<typeof storageService>;
const off = { id: 'a', name: 'a', type: 's3' as const, available: false };

beforeAll(async () => {
  i18n.addResourceBundle('de', 'translation', german);
  await i18n.changeLanguage('de');
});
afterAll(() => i18n.changeLanguage('en'));
beforeEach(() => jest.clearAllMocks());

it.each([
  [[], false, false, 'Kein Speicher konfiguriert'],
  [[], false, true, 'S3-Verbindung fehlgeschlagen'],
  [[], true, true, 'Keine Buckets vorhanden'],
  [[off], true, true, 'Alle Speicherorte nicht erreichbar'],
])('warns in the language of the page (%#)', async (locations, s3, local, title) => {
  service.getLocations.mockResolvedValue({
    locations,
    s3Status: { success: s3 },
    localStatus: { success: local },
  });
  renderHook(() => useStorageLocations());
  await waitFor(() => expect(notifyWarning).toHaveBeenCalledWith(title, expect.any(String)));
});

it('reports a failure to load in the language of the page', async () => {
  service.getLocations.mockRejectedValue('no answer');
  renderHook(() => useStorageLocations());
  await waitFor(() =>
    expect(notifyError).toHaveBeenCalledWith(
      'Fehler beim Laden der Speicherorte',
      'Die Speicherorte konnten nicht geladen werden',
    ),
  );
});

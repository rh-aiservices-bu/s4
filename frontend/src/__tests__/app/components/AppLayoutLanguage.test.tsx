/** The names that PatternFly gives its own controls, and those of the app frame, follow the language */
import React from 'react';
import i18n from 'i18next';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppLayout } from '@app/components/AppLayout/AppLayout';
import { Modal } from '@app/components/Modal/Modal';
import Emitter from '@app/utils/emitter';
import german from '../../../i18n/locales/de/translation.json';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: {
    get: jest.fn(() => Promise.resolve({ data: { disclaimer: { status: 'accepted' } } })),
    put: jest.fn(),
  },
}));
jest.mock('@app/components/AuthContext/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, authMode: 'none', logout: jest.fn() }),
}));
jest.mock('@app/components/LanguageSelector/LanguageSelector', () => ({ __esModule: true, default: () => null }));

beforeAll(() => i18n.addResourceBundle('de', 'translation', german));
afterEach(() => act(() => i18n.changeLanguage('en')));

it('names the controls of the frame and of its notifications', async () => {
  render(
    <MemoryRouter>
      <AppLayout>content</AppLayout>
    </MemoryRouter>,
  );
  await act(() => i18n.changeLanguage('de'));
  expect(screen.getByRole('button', { name: 'Benachrichtigungen' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Hilfe' })).toBeInTheDocument();

  act(() => void Emitter.emit('notification', { variant: 'success', title: 'Kopiert', description: 'x' }));
  expect(screen.getByRole('button', { name: 'Meldung schließen: Erfolgreich - Kopiert' })).toBeInTheDocument();
  expect(screen.getByText('Meldung (Erfolgreich):')).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Benachrichtigungen' }));
  expect(screen.getByRole('button', { name: 'Benachrichtigungen schließen' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Aktionen für Benachrichtigung 1' })).toBeInTheDocument();
});

it('names the "X" of a dialog, which still closes on it and on Escape', async () => {
  const onClose = jest.fn();
  render(
    <Modal isOpen onClose={onClose} aria-label="dialog">
      content
    </Modal>,
  );
  await act(() => i18n.changeLanguage('de'));
  await userEvent.click(screen.getByRole('button', { name: 'Schließen' }));
  await userEvent.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledTimes(2);
});

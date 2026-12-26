/** The names that PatternFly gives its own controls, and those of the app frame, follow the language */
import React from 'react';
import i18n from 'i18next';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppLayout } from '@app/components/AppLayout/AppLayout';
import { Modal } from '@app/components/Modal/Modal';
import { ModalHeader } from '@app/components/Modal/ModalHeader';
import { Alert } from '@app/components/Alert/Alert';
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
  expect(screen.getByRole('navigation', { name: 'Hauptnavigation' })).toBeInTheDocument();
  expect(screen.getByText('ungelesen', { selector: '.pf-v6-screen-reader' })).toBeInTheDocument();
  expect(
    screen.getByText(new Date().toLocaleDateString('de', { dateStyle: 'medium' }), { exact: false }),
  ).toBeVisible();
});

it('names the "X" of a dialog, which still closes on it and on Escape', async () => {
  const onClose = jest.fn();
  render(
    <Modal isOpen onClose={onClose} aria-label="dialog">
      content
    </Modal>,
  );
  await act(() => i18n.changeLanguage('de'));
  // The id and the icon of PatternFly's own button
  const x = screen.getByRole('button', { name: 'Schließen' });
  expect(x.getAttribute('data-ouia-component-id')).toMatch(/-ModalBoxCloseButton$/);
  await userEvent.click(x);
  await userEvent.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('says what kind of dialog it is in the language of the page', async () => {
  render(<ModalHeader title="Titel" titleIconVariant="warning" />);
  await act(() => i18n.changeLanguage('de'));
  expect(screen.getByRole('heading')).toHaveTextContent('Meldung (Warnung):Titel');
});

it('says what kind of alert it is in the language of the page', async () => {
  render(<Alert variant="info" title="Titel" isInline />);
  await act(() => i18n.changeLanguage('de'));
  expect(screen.getByText('Meldung (Info):')).toBeInTheDocument();
});

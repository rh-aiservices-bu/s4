import * as fs from 'fs';
import * as path from 'path';
import * as React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosResponse } from 'axios';
import BucketNotificationsModal from '@app/components/Buckets/BucketNotificationsModal';
import apiClient from '@app/utils/apiClient';
import Emitter from '@app/utils/emitter';

jest.mock('@app/utils/apiClient', () => ({
  __esModule: true,
  default: { get: jest.fn(), put: jest.fn(), post: jest.fn(), delete: jest.fn() },
}));

jest.mock('@app/utils/emitter', () => ({
  __esModule: true,
  default: { emit: jest.fn(), on: jest.fn(() => jest.fn()), off: jest.fn() },
}));

const api = apiClient as unknown as Record<'get' | 'put' | 'post' | 'delete', jest.Mock>;

const rule = (overrides: object = {}) => ({
  id: 'r1',
  topicArn: 'arn:aws:sns:default::s4-abc',
  endpoint: 'http://hooks.example.com/a',
  verifySsl: true,
  events: ['s3:ObjectCreated:*'],
  readOnly: false,
  ...overrides,
});

const listing = (notifications: object[], revision = 'rev1') => ({ data: { notifications, revision } });

const apiError = (status: number, error?: string, message = 'server message', extra: object = {}) =>
  new AxiosError(message, 'ERR_BAD_REQUEST', undefined, undefined, {
    data: { error, message, ...extra },
    status,
    statusText: '',
    headers: {},
    config: {},
  } as AxiosResponse);

const open = async (notifications: object[] = [], bucketName = 'bkt') => {
  api.get.mockResolvedValue(listing(notifications));
  const user = userEvent.setup();
  const view = render(<BucketNotificationsModal bucketName={bucketName} isOpen onClose={jest.fn()} />);
  await screen.findByRole('button', { name: 'Add Notification' });
  return { user, ...view };
};

type User = ReturnType<typeof userEvent.setup>;

const openAddForm = async (user: User) => user.click(screen.getByRole('button', { name: 'Add Notification' }));
const edit = async (user: User, id = 'r1') =>
  user.click(screen.getByRole('button', { name: `Edit notification ${id}` }));

const askToDelete = async (user: User, id = 'r1') =>
  user.click(screen.getByRole('button', { name: `Delete notification ${id}` }));
const confirmation = () => screen.getByRole('dialog', { name: /Remove notification\?/ });
const confirmDelete = async (user: User) => user.click(within(confirmation()).getByRole('button', { name: 'Delete' }));

const endpointInput = () => screen.getByRole('textbox', { name: /Endpoint URL/ }) as HTMLInputElement;
const checkbox = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const submitButton = () => {
  const form = endpointInput().closest('form') as HTMLFormElement;
  return form.querySelector('button[type="submit"]') as HTMLButtonElement;
};
const setEndpoint = async (user: User, value: string) => {
  await user.clear(endpointInput());
  await user.type(endpointInput(), value);
};
const putBody = (call = 0) => api.put.mock.calls[call][1];

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

describe('BucketNotificationsModal - events', () => {
  it('selects all creations and removals for a new rule, with the specific events shown as covered', async () => {
    const { user } = await open();
    await openAddForm(user);

    expect(checkbox('All object creations')).toBeChecked();
    expect(checkbox('All object removals')).toBeChecked();
    for (const name of ['Put (single upload)', 'Copy', 'Multipart upload completed', 'Delete']) {
      expect(checkbox(name)).toBeChecked();
      expect(checkbox(name)).toBeDisabled();
    }
    expect(screen.getByText(/raise the multipart event, not Put/)).toBeInTheDocument();

    await setEndpoint(user, 'http://h.example/x');
    await user.click(submitButton());

    expect(api.put).toHaveBeenCalledWith('/notifications/bkt', {
      revision: 'rev1',
      notifications: [
        {
          endpoint: 'http://h.example/x',
          verifySsl: true,
          events: ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'],
        },
      ],
    });
    expect(Emitter.emit).toHaveBeenCalledWith('notification', expect.objectContaining({ variant: 'success' }));
  });

  it('saves specific events', async () => {
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await user.click(checkbox('All object creations'));
    await user.click(checkbox('All object removals'));
    expect(screen.getByText('At least one event type must be selected')).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();

    await user.click(checkbox('Copy'));
    await user.click(checkbox('Delete'));
    await user.click(submitButton());

    expect(putBody().notifications[0].events).toEqual(['s3:ObjectCreated:Copy', 's3:ObjectRemoved:Delete']);
  });

  it('keeps events it has no checkbox for, and names them', async () => {
    const events = ['s3:ObjectCreated:Put', 's3:ObjectCreated:Post', 's3:ObjectLifecycle:Expiration:Current'];
    const { user } = await open([rule({ events })]);

    expect(screen.getByRole('grid', { name: 'Bucket Notifications' })).toHaveTextContent('Created: put');
    await edit(user);
    expect(screen.getByText(/Other events, kept as they are/)).toHaveTextContent(
      's3:ObjectCreated:Post, s3:ObjectLifecycle:Expiration:Current',
    );
    expect(checkbox('Put (single upload)')).toBeChecked();
    await user.click(checkbox('Put (single upload)'));
    await user.click(checkbox('Multipart upload completed'));
    await user.click(submitButton());

    expect(putBody().notifications[0].events).toEqual([
      's3:ObjectCreated:Post',
      's3:ObjectLifecycle:Expiration:Current',
      's3:ObjectCreated:CompleteMultipartUpload',
    ]);
  });
});

describe('BucketNotificationsModal - certificate', () => {
  it('offers verification for https only, on by default, and warns when it is off', async () => {
    const { user } = await open();
    await openAddForm(user);

    await setEndpoint(user, 'http://h.example/x');
    expect(screen.queryByRole('checkbox', { name: 'Verify certificate' })).not.toBeInTheDocument();

    await setEndpoint(user, 'https://h.example/x');
    expect(checkbox('Verify certificate')).toBeChecked();
    await user.click(checkbox('Verify certificate'));
    expect(screen.getByText('Certificate verification is off')).toBeInTheDocument();
    await user.click(submitButton());

    expect(putBody().notifications[0]).toMatchObject({ verifySsl: false });
  });

  it('does not send a certificate setting left over from an https URL with an http one', async () => {
    const { user } = await open([rule({ endpoint: 'https://h.example/', verifySsl: false })]);
    expect(screen.getByText('Certificate not verified')).toBeInTheDocument();

    await edit(user);
    await setEndpoint(user, 'http://h.example/');
    await user.click(submitButton());

    expect(putBody().notifications[0]).toMatchObject({ endpoint: 'http://h.example/', verifySsl: true });
  });
});

describe('BucketNotificationsModal - endpoint test', () => {
  const answer = (statusCode: number, responseTimeMs: number) => ({ data: { statusCode, responseTimeMs } });
  const runTest = async (user: User) => user.click(screen.getByRole('button', { name: 'Test Endpoint' }));

  it('sends the certificate setting and shows the response time', async () => {
    api.post.mockResolvedValue(answer(200, 1000));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'https://h.example/x');
    await user.click(checkbox('Verify certificate'));

    await runTest(user);

    expect(api.post).toHaveBeenCalledWith('/notifications/test-endpoint', {
      endpoint: 'https://h.example/x',
      verifySsl: false,
    });
    expect(screen.getByText('Endpoint reachable')).toBeInTheDocument();
    expect(screen.getByText(/Response time: 1000 ms/)).toBeInTheDocument();
    expect(screen.queryByText(/This endpoint is slow/)).not.toBeInTheDocument();
    expect(screen.getByText(/sent by the S4 server, not the storage engine/)).toBeInTheDocument();
  });

  it('warns about a slow endpoint and a non-2xx answer', async () => {
    api.post.mockResolvedValue(answer(503, 1001));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await runTest(user);

    expect(screen.getByText('Endpoint answered with an error status')).toBeInTheDocument();
    expect(screen.getByText(/status 503/)).toBeInTheDocument();
    expect(screen.getByText(/This endpoint is slow/)).toBeInTheDocument();
  });

  it('clears the result when the endpoint or the certificate setting changes', async () => {
    api.post.mockResolvedValue(answer(200, 5));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'https://h.example/x');

    await runTest(user);
    await user.click(checkbox('Verify certificate'));
    expect(screen.queryByText('Endpoint reachable')).not.toBeInTheDocument();

    await runTest(user);
    await user.type(endpointInput(), 'y');
    expect(screen.queryByText('Endpoint reachable')).not.toBeInTheDocument();
  });

  it('ignores the answer for a URL that has been changed since', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    api.post.mockReturnValue(new Promise((done) => (resolve = done)));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await runTest(user);
    await user.type(endpointInput(), 'y');
    resolve(answer(200, 5));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Test Endpoint' })).toBeEnabled());
    expect(screen.queryByText('Endpoint reachable')).not.toBeInTheDocument();
  });

  it('reports an unreachable endpoint, and a URL that was refused without a request', async () => {
    api.post.mockRejectedValueOnce(
      apiError(400, undefined, 'Failed to reach endpoint: connect ECONNREFUSED', {
        success: false,
        reason: 'refused',
        detail: 'connect ECONNREFUSED',
      }),
    );
    api.post.mockRejectedValueOnce(apiError(400, 'EndpointCredentialsNotSupported'));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await runTest(user);
    expect(screen.getByText('Endpoint unreachable')).toBeInTheDocument();
    expect(screen.getByText(/The connection was refused/)).toBeInTheDocument();
    expect(screen.getByText('Details: connect ECONNREFUSED')).toBeInTheDocument();

    await runTest(user);
    expect(screen.getByText('The test was not sent')).toBeInTheDocument();
    expect(screen.getByText(/Put a secret token in the URL path instead/)).toBeInTheDocument();
    expect(screen.queryByText('Endpoint unreachable')).not.toBeInTheDocument();
  });
});

describe('BucketNotificationsModal - rules made with other tools', () => {
  const readOnly = [
    rule({ id: 'regex', readOnly: true, readOnlyReasons: ['filter'], prefix: 'in/' }),
    rule({ id: 'kafka', endpoint: 'kafka://broker:9092', readOnly: true, readOnlyReasons: ['endpoint'] }),
    rule({ id: 'gone', endpoint: null, verifySsl: null, readOnly: true, readOnlyReasons: ['topicUnavailable'] }),
    rule({ id: 'dup', readOnly: true, readOnlyReasons: ['duplicateId'] }),
    rule({ id: 'dup', readOnly: true, readOnlyReasons: ['duplicateId', 'topicSettings', 'event'] }),
  ];

  it('shows the ID and topic ARN of every rule', async () => {
    await open([rule({ id: 'my rule', topicArn: 'arn:aws:sns:default::mine' })]);

    const row = screen.getByRole('row', { name: /my rule/ });
    expect(row).toHaveTextContent('Rule ID: my rule');
    expect(row).toHaveTextContent('Topic ARN: arn:aws:sns:default::mine');
  });

  it('labels read-only rules with their reasons and offers no edit', async () => {
    await open(readOnly);

    expect(screen.getAllByText('Read-only')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /Edit notification/ })).not.toBeInTheDocument();
    expect(screen.getByText(/key, metadata or tag filter/)).toBeInTheDocument();
    expect(screen.getByText('Other filters that S4 cannot show')).toBeInTheDocument();
    expect(screen.getByText('Prefix: in/')).toBeInTheDocument();
    expect(screen.getByText(/not HTTP or HTTPS/)).toBeInTheDocument();
    expect(screen.getByText('Endpoint unknown')).toBeInTheDocument();
    expect(screen.getByText('The rule may still deliver events.')).toBeInTheDocument();
    expect(screen.getByText(/topic has settings that S4 would lose/)).toBeInTheDocument();
    expect(screen.getByText(/cannot save again/)).toBeInTheDocument();
  });

  it('allows deleting them, except rules sharing an ID', async () => {
    await open(readOnly);

    for (const id of ['regex', 'kafka', 'gone']) {
      expect(screen.getByRole('button', { name: `Delete notification ${id}` })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Delete notification dup' })).not.toBeInTheDocument();
  });

  it('sends every rule it cannot edit as one to leave alone, and the other rules unchanged', async () => {
    const other = rule({
      id: 'keep',
      endpoint: 'https://h.example/a b',
      verifySsl: false,
      events: ['s3:ObjectRestore:Post'],
      prefix: ' p ',
      suffix: '.csv',
    });
    const { user } = await open([...readOnly, other, rule()]);

    await edit(user);
    await user.type(screen.getByRole('textbox', { name: 'Key suffix filter' }), '.jpg');
    await user.click(submitButton());

    expect(putBody()).toEqual({
      revision: 'rev1',
      notifications: [
        { id: 'regex', readOnly: true },
        { id: 'kafka', readOnly: true },
        { id: 'gone', readOnly: true },
        { id: 'dup', readOnly: true },
        { id: 'dup', readOnly: true },
        {
          id: 'keep',
          endpoint: 'https://h.example/a b',
          verifySsl: false,
          events: ['s3:ObjectRestore:Post'],
          prefix: ' p ',
          suffix: '.csv',
        },
        {
          id: 'r1',
          endpoint: 'http://hooks.example.com/a',
          verifySsl: true,
          events: ['s3:ObjectCreated:*'],
          suffix: '.jpg',
        },
      ],
    });
  });
});

describe('BucketNotificationsModal - delete', () => {
  it.each(['a/b', 'what?', '#1', '100%', 'a b&c=d+e'])('encodes the ID %s', async (id) => {
    const { user } = await open([rule({ id })]);

    await askToDelete(user, id);
    await confirmDelete(user);

    expect(api.delete).toHaveBeenCalledWith(`/notifications/bkt/${encodeURIComponent(id)}`);
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('asks first, naming the rule, with Cancel focused', async () => {
    const onClose = jest.fn();
    api.get.mockResolvedValue(listing([rule()]));
    const user = userEvent.setup();
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={onClose} />);
    await screen.findByRole('button', { name: 'Add Notification' });

    await askToDelete(user);

    const dialog = confirmation();
    expect(dialog).toHaveTextContent('http://hooks.example.com/a');
    expect(dialog).toHaveTextContent('Rule ID: r1');
    expect(dialog).not.toHaveTextContent('S4 cannot recreate this rule.');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());

    await user.keyboard('{Enter}');

    expect(screen.queryByRole('dialog', { name: /Remove notification/ })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete notification r1' })).toHaveFocus());

    // Escape leaves the dialog underneath open
    await askToDelete(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /Remove notification/ })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says that S4 cannot recreate a read-only rule, and moves the focus on after deleting', async () => {
    const { user } = await open([
      rule({ endpoint: null, verifySsl: null, readOnly: true, readOnlyReasons: ['topicUnavailable'] }),
    ]);

    await askToDelete(user);
    expect(confirmation()).toHaveTextContent('Endpoint unknown');
    expect(confirmation()).toHaveTextContent('S4 cannot recreate this rule.');
    await confirmDelete(user);

    expect(api.delete).toHaveBeenCalledWith('/notifications/bkt/r1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Notification' })).toHaveFocus());
  });

  it.each(['.', '..', 'x'.repeat(1001)])('offers no delete button that cannot work (%#)', async (id) => {
    await open([rule({ id })]);

    expect(screen.queryByRole('button', { name: /Delete notification/ })).not.toBeInTheDocument();
    expect(screen.getByText('S4 cannot delete a rule with this ID. Use S3 tools.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Edit notification/ })).toBeInTheDocument();
  });

  it('offers to delete a rule with the longest ID the route takes', async () => {
    const id = 'x'.repeat(1000);
    await open([rule({ id })]);

    expect(screen.getByRole('button', { name: `Delete notification ${id}` })).toBeInTheDocument();
  });

  it('explains a failure and reloads', async () => {
    api.delete.mockRejectedValue(apiError(404, 'NotFound'));
    const { user } = await open([rule()]);

    await askToDelete(user);
    await confirmDelete(user);

    expect(await screen.findByText('The rule no longer exists.')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});

describe('BucketNotificationsModal - failures', () => {
  it('explains an external server in place of the list and form, without a toast', async () => {
    api.get.mockRejectedValue(apiError(501, 'NotificationsNotSupported'));
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={jest.fn()} />);

    expect(await screen.findByText('Notifications are not available')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Notification' })).not.toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(Emitter.emit).not.toHaveBeenCalled();
  });

  it('offers no form before the rules have been read, so that none can be overwritten', async () => {
    api.get.mockRejectedValueOnce(apiError(500, 'InternalError'));
    api.get.mockResolvedValue(listing([rule()]));
    const user = userEvent.setup();
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={jest.fn()} />);

    expect(await screen.findByText('Failed to load notifications')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Notification' })).not.toBeInTheDocument();
    expect(screen.queryByText('No notifications configured')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Add Notification' })).toBeInTheDocument();
    expect(screen.queryByText('Failed to load notifications')).not.toBeInTheDocument();
  });

  it.each([
    [507, 'NotificationLimitReached', /no room for more/],
    [400, 'EndpointCredentialsNotSupported', /Put a secret token in the URL path/],
    [400, 'EndpointTooLong', /At most 512 bytes/],
    [400, 'UnsupportedEvent', /cannot store one of the events/],
    [409, 'ReadOnlyNotification', /can now only be changed with S3 tools/],
    [501, 'NotificationsNotSupported', /not supported on external S3 servers/],
    [400, 'InvalidArgument', /Refused by the storage engine \(InvalidArgument\). server message/],
    [500, 'UnknownError', /the bucket may have no room for more/],
    [429, 'Too Many Requests', /The request was not accepted: server message/],
  ])('explains %s %s, reloads the list and keeps the form', async (status, code, text) => {
    api.put.mockRejectedValue(apiError(status, code));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');

    await user.click(submitButton());

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(endpointInput()).toHaveValue('http://h.example/typed');
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('explains a server that cannot be reached', async () => {
    api.put.mockRejectedValue(new AxiosError('Network Error'));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');

    await user.click(submitButton());

    expect(await screen.findByText('The S4 server could not be reached.')).toBeInTheDocument();
  });
});

describe('BucketNotificationsModal - conflicts', () => {
  const conflict = () => api.put.mockRejectedValueOnce(apiError(409, 'NotificationsChanged'));
  const save = async (user: User) => user.click(submitButton());

  it('keeps what was typed and saves it again with the new revision, keeping the new rule', async () => {
    conflict();
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/mine');
    api.get.mockResolvedValue(listing([rule({ id: 'cli' })], 'rev2'));

    await save(user);

    expect(await screen.findByText('The rules changed in the meantime')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit notification cli' })).toBeInTheDocument();
    expect(endpointInput()).toHaveValue('http://h.example/mine');

    await save(user);

    expect(putBody(1).revision).toBe('rev2');
    expect(putBody(1).notifications.map((n: { id?: string }) => n.id)).toEqual(['cli', undefined]);
    await waitFor(() => expect(screen.queryByText('The rules changed in the meantime')).not.toBeInTheDocument());
  });

  it('says when the edited rule was changed too, and can take over the current values', async () => {
    conflict();
    const { user } = await open([rule()]);
    await edit(user);
    await user.type(screen.getByRole('textbox', { name: 'Key prefix filter' }), 'mine/');
    api.get.mockResolvedValue(listing([rule({ suffix: '.cli' })], 'rev2'));

    await save(user);

    expect(await screen.findByText('This rule was changed elsewhere')).toBeInTheDocument();
    expect(screen.getByText(/everything in this form, including fields you did not change/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Key prefix filter' })).toHaveValue('mine/');

    await user.click(screen.getByRole('button', { name: /Discard my input/ }));

    expect(screen.getByRole('textbox', { name: 'Key prefix filter' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Key suffix filter' })).toHaveValue('.cli');
    expect(screen.queryByText('This rule was changed elsewhere')).not.toBeInTheDocument();
  });

  it('continues as a new rule when the edited one is gone', async () => {
    conflict();
    const { user } = await open([rule()]);
    await edit(user);
    await setEndpoint(user, 'http://h.example/mine');
    api.get.mockResolvedValue(listing([], 'rev2'));

    await save(user);

    expect(await screen.findByText(/It has been removed/)).toBeInTheDocument();
    expect(submitButton()).toHaveTextContent('Add Notification');
    await save(user);

    expect(putBody(1)).toEqual({
      revision: 'rev2',
      notifications: [{ endpoint: 'http://h.example/mine', verifySsl: true, events: ['s3:ObjectCreated:*'] }],
    });
  });

  it('leaves the edited rule alone when it has become read-only', async () => {
    conflict();
    const { user } = await open([rule()]);
    await edit(user);
    await setEndpoint(user, 'http://h.example/mine');
    api.get.mockResolvedValue(listing([rule({ readOnly: true, readOnlyReasons: ['filter'] })], 'rev2'));

    await save(user);

    expect(await screen.findByText(/leaves the old one as it is/)).toBeInTheDocument();
    await save(user);

    expect(putBody(1).notifications).toEqual([
      { id: 'r1', readOnly: true },
      expect.objectContaining({ endpoint: 'http://h.example/mine' }),
    ]);
  });

  it('warns when a rule like the new one was already stored', async () => {
    conflict();
    const existing = rule({ endpoint: 'http://h.example/mine', events: ['s3:ObjectRemoved:*', 's3:ObjectCreated:*'] });
    const { user } = await open([existing]);
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/mine');

    await save(user);

    expect(await screen.findByText(/already listed/)).toBeInTheDocument();
  });
});

const succeeded = (title: string) =>
  expect(Emitter.emit).toHaveBeenCalledWith('notification', expect.objectContaining({ variant: 'success', title }));

describe('BucketNotificationsModal - failed saves', () => {
  const mine = 'http://h.example/mine';
  const stored = rule({ id: 'new', endpoint: mine, events: ['s3:ObjectRemoved:*', 's3:ObjectCreated:*'] });

  it.each([
    ['the answer is lost', new AxiosError('Network Error')],
    ['the same rule was added elsewhere', apiError(409, 'NotificationsChanged')],
  ])('treats an addition as done when the rule is stored although %s', async (_name, error) => {
    api.put.mockRejectedValue(error);
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, mine);
    api.get.mockResolvedValue(listing([stored], 'rev2'));

    await user.click(submitButton());

    await waitFor(() => succeeded('Notification added'));
    expect(screen.queryByText('Failed to save notification')).not.toBeInTheDocument();
    expect(screen.queryByText('The rules changed in the meantime')).not.toBeInTheDocument();
    await openAddForm(user);
    expect(endpointInput()).toHaveValue('');
  });

  it('treats an edit as done when the stored rule already says what was submitted', async () => {
    api.put.mockRejectedValue(apiError(409, 'NotificationsChanged'));
    const { user } = await open([rule()]);
    await edit(user);
    await setEndpoint(user, mine);
    api.get.mockResolvedValue(listing([rule({ endpoint: mine })], 'rev2'));

    await user.click(submitButton());

    await waitFor(() => succeeded('Notification updated'));
    expect(screen.queryByText('This rule was changed elsewhere')).not.toBeInTheDocument();
  });

  it('does not claim that the list is current when it could not be reloaded', async () => {
    api.put.mockRejectedValue(apiError(500, 'UnknownError'));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, mine);
    api.get.mockRejectedValue(new AxiosError('Network Error'));

    await user.click(submitButton());

    expect(await screen.findByText(/could not be reloaded and may be out of date/)).toBeInTheDocument();
    expect(screen.queryByText(/the list shows what is stored now/)).not.toBeInTheDocument();

    api.get.mockResolvedValue(listing([], 'rev2'));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/the list shows what is stored now/)).toBeInTheDocument();
  });

  it('removes the error once the form is changed', async () => {
    api.put.mockRejectedValue(apiError(400, 'EndpointTooLong'));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, mine);
    await user.click(submitButton());
    expect(await screen.findByText(/At most 512 bytes/)).toBeInTheDocument();

    await user.type(endpointInput(), 'x');

    expect(screen.queryByText(/At most 512 bytes/)).not.toBeInTheDocument();
    expect(screen.queryByText('Failed to save notification')).not.toBeInTheDocument();
  });

  it('disables the toggle, the fields and cancel while saving', async () => {
    let finish: (value: unknown) => void = () => undefined;
    api.put.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { user } = await open([rule()]);
    await edit(user);

    await user.click(submitButton());

    expect(screen.getByRole('button', { name: 'Edit Notification' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel Editing' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Test Endpoint' })).toBeDisabled();
    expect(endpointInput()).toBeDisabled();
    expect(checkbox('All object creations')).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Key suffix filter' })).toBeDisabled();

    finish({ data: {} });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Notification' })).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Add Notification' })).toBeEnabled();
  });

  it.each([
    ['save', 'Failed to save notification'],
    ['delete', 'Failed to remove notification'],
  ])('reports a %s that failed after the dialog was closed with a toast', async (change, title) => {
    let fail: (error: unknown) => void = () => undefined;
    const pending = new Promise((_resolve, reject) => (fail = reject));
    api.put.mockReturnValue(pending);
    api.delete.mockReturnValue(pending);
    const { user, rerender } = await open([rule()]);
    if (change === 'save') {
      await edit(user);
      await user.type(screen.getByRole('textbox', { name: 'Key suffix filter' }), '.x');
      await user.click(submitButton());
    } else {
      await askToDelete(user);
      await confirmDelete(user);
    }

    rerender(<BucketNotificationsModal bucketName="bkt" isOpen={false} onClose={jest.fn()} />);
    fail(apiError(507, 'NotificationLimitReached'));

    await waitFor(() =>
      expect(Emitter.emit).toHaveBeenCalledWith('notification', {
        variant: 'danger',
        title,
        description: expect.stringMatching(/^Bucket bkt: This bucket has no room for more/),
      }),
    );
  });
});

describe('BucketNotificationsModal - unsaved input', () => {
  const discardDialog = () => screen.getByRole('dialog', { name: /Discard unsaved changes\?/ });
  const noDiscardDialog = () =>
    expect(screen.queryByRole('dialog', { name: /Discard unsaved changes/ })).not.toBeInTheDocument();
  const answer = async (user: User, name: 'Discard' | 'Keep editing') =>
    user.click(within(discardDialog()).getByRole('button', { name }));
  const prefix = () => screen.getByRole('textbox', { name: 'Key prefix filter' });

  const openWith = async (notifications: object[]) => {
    const onClose = jest.fn();
    api.get.mockResolvedValue(listing(notifications));
    const user = userEvent.setup();
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={onClose} />);
    await screen.findByRole('button', { name: 'Add Notification' });
    return { user, onClose };
  };

  const leaving: [string, (user: User) => Promise<void>][] = [
    ['Escape', (user) => user.keyboard('{Escape}')],
    ['the close button', (user) => user.click(screen.getByRole('button', { name: 'Close' }))],
  ];

  it.each(leaving)('asks before %s closes the dialog over typed input', async (_name, leave) => {
    const { user, onClose } = await openWith([]);
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');

    await leave(user);

    await waitFor(() => expect(within(discardDialog()).getByRole('button', { name: 'Keep editing' })).toHaveFocus());
    await user.keyboard('{Escape}');
    noDiscardDialog();
    expect(onClose).not.toHaveBeenCalled();
    expect(endpointInput()).toHaveValue('http://h.example/typed');

    await leave(user);
    await answer(user, 'Discard');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each(leaving)('closes at once with %s when nothing was changed', async (_name, leave) => {
    const { user, onClose } = await openWith([rule()]);
    await edit(user);

    await leave(user);

    noDiscardDialog();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not count a choice that was undone as a change', async () => {
    const { user, onClose } = await openWith([]);
    await openAddForm(user);
    await user.click(checkbox('All object creations'));
    await user.click(checkbox('All object creations'));

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['collapsing the form', 'Edit Notification'],
    ['Cancel Editing', 'Cancel Editing'],
  ])('asks before %s drops typed input', async (_name, button) => {
    const { user } = await openWith([rule()]);
    await edit(user);
    await user.type(prefix(), 'typed/');

    await user.click(screen.getByRole('button', { name: button }));
    await answer(user, 'Keep editing');
    expect(prefix()).toHaveValue('typed/');

    await user.click(screen.getByRole('button', { name: button }));
    await answer(user, 'Discard');

    await screen.findByRole('button', { name: 'Add Notification' });
    await openAddForm(user);
    expect(prefix()).toHaveValue('');
  });

  it('asks before editing another rule drops typed input', async () => {
    const other = rule({ id: 'r2', endpoint: 'http://h.example/two' });
    const { user } = await openWith([rule(), other]);
    await edit(user);
    await user.type(prefix(), 'typed/');

    await edit(user, 'r2');
    await answer(user, 'Keep editing');
    expect(endpointInput()).toHaveValue('http://hooks.example.com/a');
    expect(prefix()).toHaveValue('typed/');

    await edit(user, 'r2');
    await answer(user, 'Discard');

    await waitFor(() => expect(endpointInput()).toHaveValue('http://h.example/two'));
    expect(prefix()).toHaveValue('');
    await waitFor(() => expect(endpointInput()).toHaveFocus());
  });

  it('keeps typed input when the edited rule is deleted', async () => {
    const { user } = await openWith([rule()]);
    await edit(user);
    await user.type(prefix(), 'typed/');
    api.get.mockResolvedValue(listing([], 'rev2'));

    await askToDelete(user);
    await confirmDelete(user);

    expect(await screen.findByText(/It has been removed/)).toBeInTheDocument();
    expect(prefix()).toHaveValue('typed/');
  });
});

describe('BucketNotificationsModal - behind a question', () => {
  const form = () => document.querySelector('#notification-endpoint')!.closest('form')!;

  it.each(['discard', 'delete'])('cannot submit the form while the %s question is open', async (question) => {
    const { user } = await open([rule()]);
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');
    const behind = form();

    if (question === 'discard') await user.keyboard('{Escape}');
    else await askToDelete(user);
    fireEvent.submit(behind);

    expect(api.put).not.toHaveBeenCalled();
  });

  it('keeps Escape from the listeners that would turn the focus traps off, until it is closed', async () => {
    const reached = jest.fn();
    const onClose = jest.fn();
    api.get.mockResolvedValue(listing([]));
    const { unmount } = render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={onClose} />);
    await screen.findByRole('button', { name: 'Add Notification' });
    document.addEventListener('keydown', reached);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(reached).not.toHaveBeenCalled();

    unmount();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(reached).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', reached);
  });

  it.each([
    ['a button outside the dialog, such as that of a toast', 'button', true],
    ['the text of a toast', 'span', false],
  ])('keeps a press on %s from the focus trap, and lets the click through', async (_name, tag, keepsFocus) => {
    await open();
    const outside = document.body.appendChild(document.createElement(tag));
    const reached = jest.fn();
    const clicked = jest.fn();
    document.addEventListener('mousedown', reached);
    document.addEventListener('touchstart', reached);
    outside.addEventListener('click', clicked);

    expect(fireEvent.mouseDown(outside)).toBe(!keepsFocus);
    expect(fireEvent.touchStart(outside)).toBe(true);
    fireEvent.click(outside);

    expect(reached).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Add Notification' }));
    expect(reached).toHaveBeenCalledTimes(1);

    document.removeEventListener('mousedown', reached);
    document.removeEventListener('touchstart', reached);
    outside.remove();
  });

  it.each([
    ['during an IME composition', { isComposing: true }],
    ['reported as taken by the input method', { keyCode: 229 }],
    ['that repeats', { repeat: true }],
  ])('ignores Escape %s', async (_name, init) => {
    const onClose = jest.fn();
    api.get.mockResolvedValue(listing([]));
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={onClose} />);
    await screen.findByRole('button', { name: 'Add Notification' });

    fireEvent.keyDown(document.body, { key: 'Escape', ...init });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks nothing when the form is no longer shown', async () => {
    api.put.mockRejectedValue(apiError(501, 'NotificationsNotSupported'));
    const onClose = jest.fn();
    api.get.mockResolvedValueOnce(listing([]));
    api.get.mockRejectedValue(apiError(501, 'NotificationsNotSupported'));
    const user = userEvent.setup();
    render(<BucketNotificationsModal bucketName="bkt" isOpen onClose={onClose} />);
    await screen.findByRole('button', { name: 'Add Notification' });
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');
    await user.click(submitButton());
    await screen.findByText('Notifications are not available');

    await user.click(screen.getByRole('button', { name: 'Close' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('BucketNotificationsModal - messages', () => {
  it('says that no answer came in time, and what that means for uploads', async () => {
    api.post.mockRejectedValue(
      apiError(400, undefined, 'Failed to reach endpoint: timeout of 10000ms exceeded', {
        success: false,
        reason: 'timeout',
        detail: 'timeout of 10000ms exceeded',
      }),
    );
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await user.click(screen.getByRole('button', { name: 'Test Endpoint' }));

    expect(screen.getByText('No answer in time')).toBeInTheDocument();
    expect(screen.getByText(/No complete answer came within 10 seconds.*at least that long/)).toBeInTheDocument();
    expect(screen.queryByText(/timeout of 10000ms/)).not.toBeInTheDocument();
    expect(screen.queryByText('Endpoint unreachable')).not.toBeInTheDocument();
  });

  it('does not claim that nothing was sent when the S4 server did not answer the test', async () => {
    api.post.mockRejectedValue(new AxiosError('Network Error'));
    const { user } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/x');

    await user.click(screen.getByRole('button', { name: 'Test Endpoint' }));

    expect(screen.getByText('The test could not be run')).toBeInTheDocument();
    expect(screen.getByText('The S4 server could not be reached.')).toBeInTheDocument();
  });

  it('says that a rule with an empty endpoint has none', async () => {
    await open([rule({ endpoint: '', readOnly: true, readOnlyReasons: ['endpoint'] })]);

    expect(screen.getByText('No endpoint set')).toBeInTheDocument();
    expect(screen.getByText('The rule may still deliver events.')).toBeInTheDocument();
  });
});

describe('BucketNotificationsModal - general', () => {
  it('says that response time is added to uploads and that the rules are shared with S3 tools', async () => {
    await open();

    expect(screen.getByText(/response time is added/)).toHaveTextContent('shared with standard S3 tools');
  });

  it('starts over when another bucket is opened', async () => {
    const { user, rerender } = await open();
    await openAddForm(user);
    await setEndpoint(user, 'http://h.example/typed');
    api.get.mockResolvedValue(listing([rule({ id: 'second' })]));

    rerender(<BucketNotificationsModal bucketName="other" isOpen onClose={jest.fn()} />);

    expect(await screen.findByRole('button', { name: 'Edit notification second' })).toBeInTheDocument();
    expect(api.get).toHaveBeenLastCalledWith('/notifications/other');
    await openAddForm(user);
    expect(endpointInput()).toHaveValue('');
  });

  it('moves the focus to the form for editing, and back afterwards', async () => {
    const { user } = await open([rule()]);

    await edit(user);
    expect(endpointInput()).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Cancel Editing' }));
    expect(screen.getByRole('button', { name: 'Add Notification' })).toHaveFocus();
  });

  it('saves with the Enter key', async () => {
    const { user } = await open();
    await openAddForm(user);

    await user.type(endpointInput(), 'http://h.example/x{Enter}');

    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('has the same translation keys in every language, with the same placeholders', () => {
    const locales = path.join(__dirname, '../../../../i18n/locales');
    const flatten = (value: object, prefix = ''): [string, string][] =>
      Object.entries(value).flatMap(([key, entry]) =>
        typeof entry === 'string'
          ? [[`${prefix}${key}`, (entry.match(/\{\{\w+\}\}/g) ?? []).sort().join()] as [string, string]]
          : flatten(entry, `${prefix}${key}.`),
      );
    const read = (language: string) =>
      flatten(JSON.parse(fs.readFileSync(path.join(locales, language, 'buckets.json'), 'utf8'))).sort();

    const languages = fs.readdirSync(locales);
    expect(languages).toHaveLength(8);
    for (const language of languages) {
      expect([language, read(language)]).toEqual([language, read('en')]);
    }
  });
});

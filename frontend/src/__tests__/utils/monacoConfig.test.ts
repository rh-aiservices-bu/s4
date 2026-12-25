/** Workers are started from their own files: the Content-Security-Policy refuses blob: workers */
jest.mock('monaco-editor', () => ({}), { virtual: true });
jest.mock('@monaco-editor/loader', () => ({ __esModule: true, default: { config: jest.fn() } }));

describe('monaco workers', () => {
  it('start from the file of their language', async () => {
    const worker = jest.fn();
    Object.assign(global, { Worker: worker });
    Object.assign(self, { MonacoEnvironment: { getWorkerUrl: (_id: string, label: string) => `/${label}.js` } });

    await import('@app/utils/monaco-config');
    const environment = (self as unknown as { MonacoEnvironment: { getWorker: (id: string, label: string) => void } })
      .MonacoEnvironment;
    environment.getWorker('workerMain.js', 'json');

    expect(worker).toHaveBeenCalledWith('/json.js', { name: 'json' });
  });
});

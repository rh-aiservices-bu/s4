import { MAX_REFUSALS, UploadPause, uploadWhenAllowed } from '@app/utils/uploadQueue';

const refusal = (retryAfter?: unknown, headers = {}) => ({
  response: { status: 429, data: { retryAfter }, headers },
});

const start = (send: jest.Mock, pause: UploadPause = { until: 0 }) => {
  const controller = new AbortController();
  const onWaiting = jest.fn();
  const done = jest.fn();
  const failed = jest.fn();
  uploadWhenAllowed(send, { pause, signal: controller.signal, onWaiting }).then(done, failed);
  return { controller, onWaiting, done, failed };
};

describe('uploadWhenAllowed', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    ['the time the server names', refusal(7), 7],
    ['the Retry-After header without a body', refusal(undefined, { 'retry-after': '9' }), 9],
    ['a minute when none is named', refusal(), 60],
    ['a minute for a value that is no number', refusal('soon'), 60],
    ['no more than five minutes', refusal(1_798_000_000), 300],
    ['at least a second', refusal(0), 1],
  ])('sends again after %s', async (_label, error, seconds) => {
    const send = jest.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const { done, onWaiting } = start(send);

    await jest.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onWaiting).toHaveBeenLastCalledWith(true);

    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(onWaiting).toHaveBeenLastCalledWith(false);
    expect(done).toHaveBeenCalled();
  });

  it('holds back every upload that shares the pause', async () => {
    const pause = { until: 0 };
    start(jest.fn().mockRejectedValueOnce(refusal(30)).mockResolvedValue(undefined), pause);
    await jest.advanceTimersByTimeAsync(0);

    const next = jest.fn().mockResolvedValue(undefined);
    const { onWaiting } = start(next, pause);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(next).not.toHaveBeenCalled();
    expect(onWaiting).toHaveBeenLastCalledWith(true);

    await jest.advanceTimersByTimeAsync(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more once cancelled while waiting', async () => {
    const send = jest.fn().mockRejectedValue(refusal(30));
    const { controller, failed } = start(send);
    await jest.advanceTimersByTimeAsync(1000);

    controller.abort();
    await jest.advanceTimersByTimeAsync(60_000);

    expect(failed).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('gives up after enough refusals', async () => {
    const error = refusal(1);
    const send = jest.fn().mockRejectedValue(error);
    const { failed } = start(send);

    await jest.advanceTimersByTimeAsync(MAX_REFUSALS * 1000);

    expect(failed).toHaveBeenCalledWith(error);
    expect(send).toHaveBeenCalledTimes(MAX_REFUSALS);
  });

  it('does not repeat other failures', async () => {
    const error = { response: { status: 409 } };
    const send = jest.fn().mockRejectedValue(error);
    const { failed } = start(send);

    await jest.advanceTimersByTimeAsync(60_000);

    expect(failed).toHaveBeenCalledWith(error);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

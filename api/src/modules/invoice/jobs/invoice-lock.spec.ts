import { withInvoiceLock } from './invoice-lock';

describe('withInvoiceLock', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('renews the lock while the operation runs, and stops when it ends', async () => {
    const lock = { key: 'key', token: 'token' };
    const locks = {
      acquire: jest.fn().mockResolvedValue(lock),
      // One failed renewal does not end the operation nor the next renewals.
      extend: jest
        .fn()
        .mockRejectedValueOnce(new Error('redis'))
        .mockResolvedValue(true),
      release: jest.fn().mockResolvedValue(undefined),
    };
    let finish!: () => void;
    const running = withInvoiceLock(
      locks as never,
      'invoice',
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await jest.advanceTimersByTimeAsync(600_000);
    expect(locks.extend).toHaveBeenCalledTimes(10);
    expect(locks.extend).toHaveBeenCalledWith(lock, 300_000);
    expect(locks.release).not.toHaveBeenCalled();

    finish();
    await running;
    await jest.advanceTimersByTimeAsync(600_000);
    expect(locks.extend).toHaveBeenCalledTimes(10);
    expect(locks.release).toHaveBeenCalledWith(lock);
  });
});

import { EventEmitter } from 'node:events';
import type { WorkerOptions } from 'node:worker_threads';

/** Threads that never answer on their own: the test decides. */
class FakeWorker extends EventEmitter {
  static readonly all: FakeWorker[] = [];
  readonly terminate = jest.fn(() => Promise.resolve(0));
  constructor(
    readonly file: string,
    readonly options: WorkerOptions,
  ) {
    super();
    FakeWorker.all.push(this);
  }
}
jest.mock('node:worker_threads', () => ({ Worker: FakeWorker }));

import {
  CertificateReadUnavailableError,
  readCertificate,
} from './certificate-reader';

const pfx = Buffer.from('arquivo-ficticio');
const read = (source: 'upload' | 'stored') => {
  const result = readCertificate('describe', pfx, 'senha-ficticia', source);
  result.catch(() => undefined);
  return result;
};
const settle = () => jest.advanceTimersByTimeAsync(0);

describe('limits of the certificate reader', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWorker.all.length = 0;
  });
  afterEach(() => jest.useRealTimers());

  it('terminates the thread of a file that takes too long, and refuses the file', async () => {
    const result = read('upload');
    await jest.advanceTimersByTimeAsync(9_999);
    expect(FakeWorker.all[0].terminate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(FakeWorker.all[0].terminate).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toMatchObject({
      name: 'CertificateReadTimeoutError',
    });
  });

  it('does not blame a stored certificate for a server that is out of time', async () => {
    const result = read('stored');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(FakeWorker.all[0].terminate).toHaveBeenCalledTimes(1);
    await expect(result).rejects.toBeInstanceOf(
      CertificateReadUnavailableError,
    );
  });

  it('opens a few files at a time, and files being sent never delay the stored ones', async () => {
    const uploads = [read('upload'), read('upload'), read('upload')];
    await settle();
    expect(FakeWorker.all).toHaveLength(2);
    const stored = read('stored');
    await settle();
    expect(FakeWorker.all).toHaveLength(3);
    FakeWorker.all[2].emit('message', { ok: true, value: 'stored' });
    await expect(stored).resolves.toBe('stored');
    FakeWorker.all[0].emit('message', { ok: true, value: 'first' });
    await expect(uploads[0]).resolves.toBe('first');
    await settle();
    expect(FakeWorker.all).toHaveLength(4);
    FakeWorker.all[1].emit('message', { ok: true, value: 'second' });
    FakeWorker.all[3].emit('message', { ok: true, value: 'third' });
    await expect(Promise.all(uploads)).resolves.toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('gives up waiting for a place after a while, and keeps the line working', async () => {
    const busy = [read('upload'), read('upload')];
    await jest.advanceTimersByTimeAsync(5_000);
    FakeWorker.all.forEach((w) => w.emit('message', { ok: true, value: 1 }));
    await Promise.all(busy);
    // Each file that is refused by time frees its place for the next: nobody waits for ever.
    const many = Array.from({ length: 8 }, () => read('upload'));
    await jest.advanceTimersByTimeAsync(20_000);
    const results = await Promise.allSettled(many);
    const names = results.map((r) =>
      r.status === 'rejected' ? (r.reason as Error).name : 'ok',
    );
    expect(names.slice(0, 4)).toEqual(
      Array(4).fill('CertificateReadTimeoutError'),
    );
    expect(names.at(-1)).toBe('CertificateReadUnavailableError');
    await jest.advanceTimersByTimeAsync(10_000);
    const started = FakeWorker.all.length;
    const after = read('upload');
    await settle();
    expect(FakeWorker.all).toHaveLength(started + 1);
    FakeWorker.all.at(-1)?.emit('message', { ok: true, value: 'after' });
    await expect(after).resolves.toBe('after');
  });

  it('answers with a plain refusal when the thread dies, without repeating its message', async () => {
    const result = read('upload');
    await settle();
    FakeWorker.all[0].emit('error', new Error('senha-ficticia'));
    await expect(result).rejects.toThrow('the file could not be opened');
  });

  it('passes the password in memory only: not in arguments or environment', async () => {
    const result = read('upload');
    await settle();
    const { options } = FakeWorker.all[0];
    expect(options.env).toEqual({});
    expect(
      JSON.stringify([options.argv, options.execArgv, options.name]),
    ).not.toContain('senha-ficticia');
    FakeWorker.all[0].emit('message', { ok: true, value: null });
    await result;
  });
});

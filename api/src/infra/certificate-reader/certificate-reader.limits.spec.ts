import { EventEmitter } from 'node:events';
import type { WorkerOptions } from 'node:worker_threads';

/** Threads that never answer on their own: the test decides. */
class FakeWorker extends EventEmitter {
  static readonly all: FakeWorker[] = [];
  static noRoom = false;
  readonly terminate = jest.fn(() => Promise.resolve(0));
  constructor(
    readonly file: string,
    readonly options: WorkerOptions,
  ) {
    super();
    if (FakeWorker.noRoom) throw new Error('no room for a thread');
    FakeWorker.all.push(this);
  }
}
jest.mock('node:worker_threads', () => ({ Worker: FakeWorker }));

import {
  CertificateReadUnavailableError,
  readCertificate,
  type CertificateSource,
} from './certificate-reader';

const pfx = Buffer.from('arquivo-ficticio');
let workspaces = 0;
const open = (source: CertificateSource) => {
  const result = readCertificate('describe', pfx, 'senha-ficticia', source);
  result.catch(() => undefined);
  return result;
};
/** `upload` and `stored` come from a workspace of their own; any other name is the workspace that sends. */
const read = (from: string) => {
  if (from === 'stored') return open({ storedOf: `w-${++workspaces}` });
  return open({ uploadedBy: from === 'upload' ? `w-${++workspaces}` : from });
};
const settle = () => jest.advanceTimersByTimeAsync(0);
/** Lets every read end, so nothing is left in line for the next test. */
const drain = () => jest.advanceTimersByTimeAsync(120_000);
const outcomeOf = (result: Promise<unknown>) =>
  result.then(
    () => 'ok',
    (error: Error) => error.name,
  );

describe('limits of the certificate reader', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    FakeWorker.all.length = 0;
    FakeWorker.noRoom = false;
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

  it('takes one file of each workspace at a time, so another workspace always finds a place', async () => {
    const many = Array.from({ length: 6 }, () => read('escritorio-a'));
    await settle();
    expect(FakeWorker.all).toHaveLength(1);
    const other = read('escritorio-b');
    await settle();
    expect(FakeWorker.all).toHaveLength(2);
    FakeWorker.all[1].emit('message', { ok: true, value: 'b' });
    await expect(other).resolves.toBe('b');
    for (let i = 0; i < many.length; i++) {
      (i === 0 ? FakeWorker.all[0] : FakeWorker.all.at(-1))?.emit('message', {
        ok: true,
        value: i,
      });
      await expect(many[i]).resolves.toBe(i);
      await settle();
    }
  });

  it('answers at once when the part of a workspace in the line is full', async () => {
    const accepted = Array.from({ length: 6 }, () => read('escritorio-a'));
    await expect(outcomeOf(read('escritorio-a'))).resolves.toBe(
      'CertificateReadUnavailableError',
    );
    const other = outcomeOf(read('escritorio-b'));
    await settle();
    expect(FakeWorker.all).toHaveLength(2);
    await drain();
    await Promise.allSettled(accepted);
    await expect(other).resolves.toBe('CertificateReadTimeoutError');
  });

  it('answers at once when the whole line is full, and never makes the stored ones wait', async () => {
    const line = Array.from({ length: 22 }, () => read('upload'));
    await expect(outcomeOf(read('upload'))).resolves.toBe(
      'CertificateReadUnavailableError',
    );
    const stored = read('stored');
    await settle();
    FakeWorker.all.at(-1)?.emit('message', { ok: true, value: 'stored' });
    await expect(stored).resolves.toBe('stored');
    await drain();
    await Promise.allSettled(line);
  });

  describe('stored certificates', () => {
    const BUSY = 'CertificateReadUnavailableError';
    const stored = (workspace: string) => open({ storedOf: workspace });
    /** The thread that reads for `workspace` answers `ms` after it starts. */
    const answerAfter = (ms: number) => {
      const seen = FakeWorker.all.length;
      return setInterval(() => {
        for (const worker of FakeWorker.all.slice(seen))
          if (!answered.has(worker)) {
            answered.add(worker);
            setTimeout(
              () => worker.emit('message', { ok: true, value: 1 }),
              ms,
            );
          }
      }, 10);
    };
    const answered = new Set<FakeWorker>();
    let answers: NodeJS.Timeout | undefined;
    afterEach(async () => {
      await drain();
      clearInterval(answers);
    });

    it('leaves places for the other workspaces when one has a lot to open', async () => {
      Array.from({ length: 20 }, () => stored('escritorio-a'));
      await settle();
      expect(FakeWorker.all).toHaveLength(2);
      const other = stored('escritorio-b');
      await settle();
      expect(FakeWorker.all).toHaveLength(3);
      FakeWorker.all[2].emit('message', { ok: true, value: 'b' });
      await expect(other).resolves.toBe('b');
    });

    it('gives the next free place to the workspace that holds the fewest', async () => {
      for (const workspace of ['a', 'b'])
        Array.from({ length: 10 }, () => stored(workspace));
      const other = stored('c');
      await settle();
      expect(FakeWorker.all).toHaveLength(4);
      FakeWorker.all[0].emit('message', { ok: true, value: 'a' });
      await settle();
      FakeWorker.all[4].emit('message', { ok: true, value: 'c' });
      await expect(other).resolves.toBe('c');
    });

    it('takes turns when more workspaces have a lot to open than there are places', async () => {
      answers = answerAfter(5_000);
      for (const workspace of ['a', 'b', 'c', 'd', 'e', 'f'])
        Array.from({ length: 10 }, () => stored(workspace));
      let other = 'waiting';
      void outcomeOf(stored('escritorio-b')).then((o) => (other = o));
      await jest.advanceTimersByTimeAsync(20_000);
      expect(other).toBe('ok');
    });

    it('asks only the workspace that filled its part to try again, and takes it back later', async () => {
      answers = answerAfter(1_000);
      const many = Array.from({ length: 60 }, () =>
        outcomeOf(stored('escritorio-a')),
      );
      const other = outcomeOf(stored('escritorio-b'));
      await jest.advanceTimersByTimeAsync(30_000);
      const outcomes = await Promise.all(many);
      expect(new Set(outcomes)).toEqual(new Set(['ok', BUSY]));
      expect(outcomes.filter((o) => o === 'ok').length).toBeGreaterThan(20);
      await expect(other).resolves.toBe('ok');
      const again = outcomeOf(stored('escritorio-a'));
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(again).resolves.toBe('ok');
    });

    it('holds fewer requests than one process takes, however many workspaces ask', async () => {
      let waiting = 0;
      for (let i = 0; i < 400; i++) {
        waiting++;
        void outcomeOf(stored(`escritorio-${i % 20}`)).then(() => waiting--);
      }
      await settle();
      expect(waiting).toBeGreaterThan(50);
      expect(waiting).toBeLessThan(200);
    });
  });

  it('tells a thread that ended without an answer from a refused stored certificate', async () => {
    for (const event of ['error', 'exit']) {
      const result = outcomeOf(read('stored'));
      await settle();
      FakeWorker.all.at(-1)?.emit(event, new Error('out of memory'));
      await expect(result).resolves.toBe('CertificateReadUnavailableError');
    }
    const refused = outcomeOf(read('stored'));
    await settle();
    FakeWorker.all.at(-1)?.emit('message', {
      ok: false,
      name: 'CertificateLoadError',
      message: 'invalid PFX or wrong password',
    });
    await expect(refused).resolves.toBe('CertificateLoadError');
  });

  it('refuses no file, sent or stored, when the server has no room for a thread', async () => {
    FakeWorker.noRoom = true;
    for (const from of ['upload', 'stored'])
      await expect(outcomeOf(read(from))).resolves.toBe(
        'CertificateReadUnavailableError',
      );
    // The places are given back.
    FakeWorker.noRoom = false;
    const after = read('upload');
    await settle();
    FakeWorker.all[0].emit('message', { ok: true, value: 'after' });
    await expect(after).resolves.toBe('after');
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

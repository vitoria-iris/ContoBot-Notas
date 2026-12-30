import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { A1Certificate } from 'open-nfse';
import type { ParsedP12 } from '@/modules/certificate/domain/certificate';
import type { LoadedCertificate } from '@/modules/fiscal-core/domain/ports/xml.port';
import { ReadLane } from './read-lane';

export interface CertificateReadResults {
  /** Holder, validity and the other facts shown to the customer. */
  describe: Omit<ParsedP12, 'p12Buffer'>;
  /** Throws when the certificate does not come from an ICP-Brasil authority. */
  'check-chain': void;
  /** Key and chain for the NF-e and NFC-e. */
  sefaz: LoadedCertificate;
  /** Key and certificate for the national NFS-e. */
  nfse: A1Certificate;
}
export type CertificateReadTask = keyof CertificateReadResults;

export interface CertificateReadRequest {
  readonly task: CertificateReadTask;
  readonly pfx: Uint8Array<ArrayBuffer>;
  readonly password: string;
}

type Answer =
  { ok: true; value: unknown } | { ok: false; name: string; message: string };

/** The file itself was refused. `name` and `message` are the ones of the original error. */
export class CertificateReadError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/** The file took longer than the time limit. For a file being sent, the same as an unusable one. */
export class CertificateReadTimeoutError extends CertificateReadError {
  constructor() {
    super('CertificateReadTimeoutError', 'the file took too long to open');
  }
}

/**
 * The server could not open the file now: busy, no thread available, or a stored certificate, which
 * already opened once, without an answer. It says nothing about the certificate: try again, never
 * refuse a note for it.
 */
export class CertificateReadUnavailableError extends Error {
  constructor() {
    super('The certificate could not be opened now; try again');
    this.name = 'CertificateReadUnavailableError';
  }
}

/** The thread ended, or never started, without an answer about the file. */
class CertificateReadNoAnswerError extends CertificateReadError {
  constructor() {
    super('CertificateReadError', 'the file could not be opened');
  }
}

/**
 * A file someone is sending now, never opened before, or a certificate that was accepted before.
 * Either way it says the workspace it is for, so each one has its part of the line.
 */
export type CertificateSource =
  { readonly uploadedBy: string } | { readonly storedOf: string };

/** Files being sent and stored certificates wait in separate lines: sending never delays issuing. */
const LANES = {
  /** One workspace opens one file at a time and holds part of the line: there is room for the others. */
  upload: new ReadLane({
    timeoutMs: 10_000,
    concurrency: 2,
    maxWaitMs: 20_000,
    maxWaiting: 20,
    perOwner: { concurrency: 1, maxWaiting: 5 },
  }),
  /**
   * Generous with time: it only stops a read that hangs. The part of a workspace in the line is wider
   * than what the worker opens at once, so background work waits and only a flood of requests is told
   * to try again. The whole line stays below the requests one process takes (`MAX_CONCURRENT_REQUESTS`).
   */
  stored: new ReadLane({
    timeoutMs: 60_000,
    concurrency: 4,
    maxWaitMs: 60_000,
    maxWaiting: 120,
    perOwner: { concurrency: 2, maxWaiting: 30 },
  }),
};

const MAX_HEAP_MB = 128;
/** Compiled, the worker is a sibling .js file. Under ts-node or Jest it is TypeScript. */
const COMPILED = __filename.endsWith('.js');
const WORKER_FILE = join(
  __dirname,
  `certificate-reader.worker.${COMPILED ? 'js' : 'ts'}`,
);
const TYPESCRIPT_LOADERS = [
  '-r',
  'ts-node/register/transpile-only',
  '-r',
  'tsconfig-paths/register',
];

/**
 * Opens a customer's PKCS#12 file in a thread of its own. The file decides how much work opening it
 * takes, and that work is synchronous, so it must never run in the thread that answers requests.
 * When the time is over the thread is terminated, whatever it is doing.
 *
 * The file and the password travel in memory only: never in arguments, environment or messages.
 */
export async function readCertificate<T extends CertificateReadTask>(
  task: T,
  pfx: Buffer,
  password: string,
  source: CertificateSource,
): Promise<CertificateReadResults[T]> {
  const stored = 'storedOf' in source;
  const lane = stored ? LANES.stored : LANES.upload;
  const leave = await lane.enter(stored ? source.storedOf : source.uploadedBy);
  if (!leave) throw new CertificateReadUnavailableError();
  try {
    return (await runWorker(
      // A copy: a small Buffer is a slice of a pool shared with unrelated data.
      { task, pfx: new Uint8Array(pfx), password },
      lane.timeoutMs,
    )) as CertificateReadResults[T];
  } catch (error) {
    // Only an answer of the thread says something about a certificate that already opened once.
    if (
      stored &&
      (error instanceof CertificateReadTimeoutError ||
        error instanceof CertificateReadNoAnswerError)
    )
      throw new CertificateReadUnavailableError();
    throw error;
  } finally {
    leave();
  }
}

function runWorker(
  request: CertificateReadRequest,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(WORKER_FILE, {
        name: 'certificate-reader',
        workerData: request,
        // Nothing of the process leaks into the thread: no secrets, no preloaded instrumentation.
        env: {},
        execArgv: COMPILED ? [] : TYPESCRIPT_LOADERS,
        resourceLimits: COMPILED ? { maxOldGenerationSizeMb: MAX_HEAP_MB } : {},
      });
    } catch {
      // The server has no room for another thread: the file was not even looked at.
      reject(new CertificateReadUnavailableError());
      return;
    }
    let finished = false;
    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // Waits for the thread to be gone, so a place in the line is a place in the CPU.
      void worker.terminate().then(settle, settle);
    };
    const timer = setTimeout(
      () => finish(() => reject(new CertificateReadTimeoutError())),
      timeoutMs,
    );
    worker.once('message', (answer: Answer) =>
      finish(() =>
        answer.ok
          ? resolve(answer.value)
          : reject(new CertificateReadError(answer.name, answer.message)),
      ),
    );
    // The thread died without an answer (out of memory, for instance). Its message is not repeated.
    const died = () => finish(() => reject(new CertificateReadNoAnswerError()));
    worker.once('error', died);
    worker.once('exit', died);
  });
}

import { parentPort, workerData } from 'node:worker_threads';
import type {
  CertificateReadRequest,
  CertificateReadResults,
  CertificateReadTask,
} from './certificate-reader';
import { limitKeyDerivation, useNativePbkdf2 } from './key-derivation';

type Open<T extends CertificateReadTask> = (
  pfx: Buffer,
  password: string,
) => CertificateReadResults[T] | Promise<CertificateReadResults[T]>;

/* eslint-disable @typescript-eslint/no-require-imports -- each task loads only what it needs */
const TASKS: {
  [T in CertificateReadTask]: () => Open<T> | Promise<Open<T>>;
} = {
  describe: () => {
    const { CertificateParserService } =
      require('@/modules/certificate/domain/certificate-parser.service') as typeof import('@/modules/certificate/domain/certificate-parser.service');
    return (pfx, password) => {
      const { p12Buffer: _sameFile, ...description } =
        new CertificateParserService().parseP12(pfx, password);
      return description;
    };
  },
  'check-chain': () => {
    const { assertIcpBrasilChain } =
      require('@/modules/certificate/application/icp-chain') as typeof import('@/modules/certificate/application/icp-chain');
    return (pfx, password) => assertIcpBrasilChain(pfx, password);
  },
  sefaz: () => {
    const { loadCertificate } =
      require('@/infra/external/nfe/sefaz/certificate-loader') as typeof import('@/infra/external/nfe/sefaz/certificate-loader');
    return loadCertificate;
  },
  nfse: async () => (await import('open-nfse')).parsePfx,
};
/* eslint-enable @typescript-eslint/no-require-imports */

/** Opens one file, answers and ends. The thread is never reused, so nothing of a file stays behind. */
async function main(): Promise<void> {
  const { task, pfx, password } = workerData as CertificateReadRequest;
  // Outside the "try": a failure to load the code is the server's, so the thread ends without an answer.
  limitKeyDerivation();
  useNativePbkdf2();
  const open = await TASKS[task]();
  try {
    const value = await open(Buffer.from(pfx), password);
    parentPort?.postMessage({ ok: true, value });
  } catch (error) {
    // Only the name and the message leave the thread: a cause or a stack could carry file contents.
    const { name, message } =
      error instanceof Error ? error : new Error('unreadable certificate');
    parentPort?.postMessage({ ok: false, name, message });
  }
}

void main();

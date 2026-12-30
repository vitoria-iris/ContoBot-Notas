import { parentPort, workerData } from 'node:worker_threads';
import type {
  CertificateReadRequest,
  CertificateReadResults,
  CertificateReadTask,
} from './certificate-reader';
import { limitKeyDerivation, useNativePbkdf2 } from './key-derivation';

/* eslint-disable @typescript-eslint/no-require-imports -- each task loads only what it needs */
const TASKS: {
  [T in CertificateReadTask]: (
    pfx: Buffer,
    password: string,
  ) => CertificateReadResults[T] | Promise<CertificateReadResults[T]>;
} = {
  describe: (pfx, password) => {
    const { CertificateParserService } =
      require('@/modules/certificate/domain/certificate-parser.service') as typeof import('@/modules/certificate/domain/certificate-parser.service');
    const { p12Buffer: _sameFile, ...description } =
      new CertificateParserService().parseP12(pfx, password);
    return description;
  },
  'check-chain': (pfx, password) => {
    const { assertIcpBrasilChain } =
      require('@/modules/certificate/application/icp-chain') as typeof import('@/modules/certificate/application/icp-chain');
    assertIcpBrasilChain(pfx, password);
  },
  sefaz: (pfx, password) => {
    const { loadCertificate } =
      require('@/infra/external/nfe/sefaz/certificate-loader') as typeof import('@/infra/external/nfe/sefaz/certificate-loader');
    return loadCertificate(pfx, password);
  },
  nfse: async (pfx, password) =>
    (await import('open-nfse')).parsePfx(pfx, password),
};
/* eslint-enable @typescript-eslint/no-require-imports */

/** Opens one file, answers and ends. The thread is never reused, so nothing of a file stays behind. */
async function main(): Promise<void> {
  const { task, pfx, password } = workerData as CertificateReadRequest;
  try {
    limitKeyDerivation();
    useNativePbkdf2();
    const value = await TASKS[task](Buffer.from(pfx), password);
    parentPort?.postMessage({ ok: true, value });
  } catch (error) {
    // Only the name and the message leave the thread: a cause or a stack could carry file contents.
    const { name, message } =
      error instanceof Error ? error : new Error('unreadable certificate');
    parentPort?.postMessage({ ok: false, name, message });
  }
}

void main();

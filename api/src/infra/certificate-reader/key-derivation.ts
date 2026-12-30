/* eslint-disable @typescript-eslint/no-unsafe-assignment,@typescript-eslint/no-unsafe-call,@typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-return */
import * as forge from 'node-forge';

/**
 * The most repetitions one encrypted part of a PKCS#12 file (its MAC, its certificates, its key) may
 * ask for. OpenSSL and Windows write about 2,000, Java 10,000 and Firefox (NSS) 600,000. node-forge
 * compares each count with this ceiling right before the derivation it belongs to, including the
 * ones that only show up after an outer part is decrypted, so a larger count costs nothing.
 */
export const MAX_KEY_DERIVATION_ITERATIONS = 1_000_000;

/** Pinned here, whatever the default of the installed node-forge is. */
export function limitKeyDerivation(): void {
  forge.pki.pbe.maxIterations = MAX_KEY_DERIVATION_ITERATIONS;
}

const NATIVE_DIGESTS = new Set(['sha1', 'sha256', 'sha384', 'sha512']);

/**
 * node-forge derives PBES2 keys in plain JavaScript because it passes the digest as an object; by
 * name, the same function uses the native PBKDF2. A file with 600,000 repetitions then opens in
 * about a second instead of ten. For the reader's thread only.
 */
export function useNativePbkdf2(): void {
  const derive = forge.pkcs5.pbkdf2;
  forge.pkcs5.pbkdf2 = (
    password: string,
    salt: string,
    iterations: number,
    length: number,
    digest: { algorithm?: string } | string | null | undefined,
    ...rest: unknown[]
  ) => {
    const name = typeof digest === 'object' ? digest?.algorithm : digest;
    return derive(
      password,
      salt,
      iterations,
      length,
      name && NATIVE_DIGESTS.has(name) ? name : digest,
      ...rest,
    );
  };
}

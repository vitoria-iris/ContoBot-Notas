import { createHash } from 'node:crypto';
import type { A1Certificate, CertificateProvider } from 'open-nfse';
import { readCertificate } from '@/infra/certificate-reader/certificate-reader';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50;

interface Entry {
  readonly certificate: A1Certificate;
  readonly storedAt: number;
}

type Parse = (
  pfx: Buffer,
  password: string,
  tenantId: string,
) => A1Certificate | Promise<A1Certificate>;

/** `parsePfx` of open-nfse, in a separate thread and with a time limit. */
const readInThread: Parse = (pfx, password, tenantId) =>
  readCertificate('nfse', pfx, password, { storedOf: tenantId });

interface CacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly parse?: Parse;
}

/**
 * Keeps the opened A1 certificate (PKCS#12 decrypted, key and certificate as PEM) in this process'
 * memory, so a note does not pay for decrypting the same .pfx again. Opening it costs
 * several milliseconds of CPU with node-forge, once for every note.
 *
 * The key is a hash of tenant + .pfx bytes + password: sending a new certificate (or a new
 * password) is a different key, so it can never receive the old one, and two tenants never
 * share an entry. Nothing is written to disk or logged; the entry lives at most `ttlMs` and the
 * cache holds at most `maxEntries` (the least recently used one leaves first). An expired
 * certificate is never served from here: it is opened again, which refuses it.
 */
export class ParsedCertificateCache {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly parse: Parse;
  /** Being opened now: two notes at once open the same certificate a single time. */
  private readonly opening = new Map<string, Promise<A1Certificate>>();

  constructor(options: CacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.parse = options.parse ?? readInThread;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  /** The opened certificate; opens (and remembers) it on the first use. Throws what `parsePfx` throws. */
  async get(
    tenantId: string | undefined,
    pfx: Buffer,
    password: string,
  ): Promise<A1Certificate> {
    const key = this.keyOf(tenantId, pfx, password);
    const now = this.now();
    const hit = this.entries.get(key);
    if (hit) {
      const fresh =
        now - hit.storedAt < this.ttlMs &&
        hit.certificate.expiresOn.getTime() > now;
      if (fresh) {
        // Re-insert so the Map order is the use order (least recently used first).
        this.entries.delete(key);
        this.entries.set(key, hit);
        return hit.certificate;
      }
      this.entries.delete(key);
    }
    let opening = this.opening.get(key);
    if (!opening) {
      opening = this.open(key, pfx, password, tenantId ?? '').finally(() =>
        this.opening.delete(key),
      );
      this.opening.set(key, opening);
    }
    return opening;
  }

  private async open(
    key: string,
    pfx: Buffer,
    password: string,
    tenantId: string,
  ): Promise<A1Certificate> {
    const certificate = await this.parse(pfx, password, tenantId);
    this.entries.set(key, { certificate, storedAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      const [oldest] = this.entries.keys();
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return certificate;
  }

  /** What `NfseClient` takes as `certificado`: it opens the certificate through this cache. */
  provider(
    tenantId: string | undefined,
    pfx: Buffer,
    password: string,
  ): CertificateProvider {
    return {
      load: () => this.get(tenantId, pfx, password),
    };
  }

  private keyOf(
    tenantId: string | undefined,
    pfx: Buffer,
    password: string,
  ): string {
    return createHash('sha256')
      .update(tenantId ?? '')
      .update('\0')
      .update(pfx)
      .update('\0')
      .update(password)
      .digest('hex');
  }
}

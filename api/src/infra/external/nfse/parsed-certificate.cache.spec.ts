import type { A1Certificate } from 'open-nfse';
import { ParsedCertificateCache } from './parsed-certificate.cache';

const MINUTE = 60_000;

describe('ParsedCertificateCache', () => {
  let now: number;
  let parse: jest.Mock<A1Certificate, [Buffer, string, string]>;

  const certificate = (
    expiresInMs = 365 * 24 * 60 * MINUTE,
  ): A1Certificate => ({
    keyPem: `key-${parse.mock.calls.length}`,
    certPem: `cert-${parse.mock.calls.length}`,
    issuedOn: new Date(now - MINUTE),
    expiresOn: new Date(now + expiresInMs),
    subject: 'Empresa 11222333000181',
  });

  const build = (options: { ttlMs?: number; maxEntries?: number } = {}) =>
    new ParsedCertificateCache({ ...options, now: () => now, parse });

  beforeEach(() => {
    now = Date.parse('2026-11-28T12:00:00Z');
    parse = jest.fn<A1Certificate, [Buffer, string, string]>(() =>
      certificate(),
    );
  });

  it('opens the certificate once and serves the next notes from memory', async () => {
    const cache = build();
    const pfx = Buffer.from('pfx-a');

    const first = await cache.get('tenant-1', pfx, 'secret');
    const second = await cache.get('tenant-1', Buffer.from('pfx-a'), 'secret');

    expect(second).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('opens again for a new certificate or a new password', async () => {
    const cache = build();

    const old = await cache.get('tenant-1', Buffer.from('pfx-a'), 'secret');
    const renewed = await cache.get('tenant-1', Buffer.from('pfx-b'), 'secret');
    const otherPassword = await cache.get(
      'tenant-1',
      Buffer.from('pfx-a'),
      'other',
    );

    expect(parse).toHaveBeenCalledTimes(3);
    expect(renewed).not.toBe(old);
    expect(otherPassword).not.toBe(old);
  });

  it('never shares an entry between tenants', async () => {
    const cache = build();
    const pfx = Buffer.from('same-bytes');

    const a = await cache.get('tenant-a', pfx, 'secret');
    const b = await cache.get('tenant-b', pfx, 'secret');

    expect(parse).toHaveBeenCalledTimes(2);
    expect(b).not.toBe(a);
    expect(await cache.get('tenant-a', pfx, 'secret')).toBe(a);
  });

  it('forgets an entry after the time limit', async () => {
    const cache = build({ ttlMs: 10 * MINUTE });
    const pfx = Buffer.from('pfx-a');

    await cache.get('tenant-1', pfx, 'secret');
    now += 9 * MINUTE;
    await cache.get('tenant-1', pfx, 'secret');
    expect(parse).toHaveBeenCalledTimes(1);

    now += 2 * MINUTE;
    await cache.get('tenant-1', pfx, 'secret');
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('does not serve a certificate that expired meanwhile', async () => {
    parse.mockImplementation(() => certificate(5 * MINUTE));
    const cache = build({ ttlMs: 60 * MINUTE });
    const pfx = Buffer.from('pfx-a');

    await cache.get('tenant-1', pfx, 'secret');
    now += 6 * MINUTE;
    parse.mockImplementation(() => {
      throw new Error('certificate expired');
    });

    await expect(cache.get('tenant-1', pfx, 'secret')).rejects.toThrow(
      'certificate expired',
    );
    expect(cache.size).toBe(0);
  });

  it('keeps at most the limit and drops the least recently used first', async () => {
    const cache = build({ maxEntries: 2 });
    const [a, b, c] = ['a', 'b', 'c'].map((name) => Buffer.from(`pfx-${name}`));

    await cache.get('t', a, 'x');
    await cache.get('t', b, 'x');
    await cache.get('t', a, 'x'); // a is now newer than b
    await cache.get('t', c, 'x'); // evicts b
    expect(cache.size).toBe(2);
    expect(parse).toHaveBeenCalledTimes(3);

    await cache.get('t', a, 'x');
    expect(parse).toHaveBeenCalledTimes(3);
    await cache.get('t', b, 'x');
    expect(parse).toHaveBeenCalledTimes(4);
  });

  it('does not remember a certificate that failed to open (wrong password)', async () => {
    const cache = build();
    parse.mockImplementationOnce(() => {
      throw new Error('wrong password');
    });

    await expect(cache.get('t', Buffer.from('pfx-a'), 'bad')).rejects.toThrow(
      'wrong password',
    );
    expect(cache.size).toBe(0);
    await expect(
      cache.get('t', Buffer.from('pfx-a'), 'good'),
    ).resolves.toBeDefined();
  });

  it('gives the client a provider that opens through the cache and rejects like parsePfx', async () => {
    const cache = build();
    const provider = cache.provider('t', Buffer.from('pfx-a'), 'secret');

    const [first, second] = await Promise.all([
      provider.load(),
      cache.provider('t', Buffer.from('pfx-a'), 'secret').load(),
    ]);
    expect(second).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);

    parse.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await expect(
      cache.provider('t', Buffer.from('pfx-z'), 'secret').load(),
    ).rejects.toThrow('boom');
  });

  it('clear empties the cache', async () => {
    const cache = build();
    await cache.get('t', Buffer.from('pfx-a'), 'x');
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

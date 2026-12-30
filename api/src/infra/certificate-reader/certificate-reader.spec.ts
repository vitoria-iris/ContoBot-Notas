/* eslint-disable @typescript-eslint/no-unsafe-return,@typescript-eslint/no-unsafe-call,@typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-argument */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as forge from 'node-forge';
import {
  openCertificate,
  CertificateLoadError,
} from '@/infra/external/nfe/sefaz/certificate-loader';
import { checkIcpBrasilChain } from '@/modules/certificate/application/icp-chain';
import { CertificateParserService } from '@/modules/certificate/domain/certificate-parser.service';
import { CertificateInvalidError } from '@/modules/certificate/domain/errors';
import { makeTestA1 } from '../../../test/fixtures/nfe/test-a1';
import { readCertificate } from './certificate-reader';
import {
  MAX_KEY_DERIVATION_ITERATIONS,
  useNativePbkdf2,
} from './key-derivation';

jest.setTimeout(60_000);

const PASSWORD = 'senha-ficticia-do-teste';
const CNPJ = '11222333000181';
const WORKSPACE = 'escritorio-ficticio';
const UPLOAD = { uploadedBy: WORKSPACE };
const STORED = { storedOf: WORKSPACE };
const parser = new CertificateParserService();
const plain = makeTestA1({ cnpj: CNPJ, password: PASSWORD }).pfx;

const integer = (value: number) =>
  forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.INTEGER,
    false,
    forge.asn1.integerToDer(value).getBytes(),
  );
const encode = (asn1: any) =>
  Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');

/** The same file, with another repetition count written in the MAC. */
function withMacCount(count: number): Buffer {
  const p12 = forge.asn1.fromDer(plain.toString('binary')) as any;
  p12.value[2].value[2] = integer(count);
  return encode(p12);
}

const { Class, Type, create, oidToDer } = forge.asn1 as any;
const sequence = (...value: any[]) =>
  create(Class.UNIVERSAL, Type.SEQUENCE, true, value);
const oid = (value: string) =>
  create(Class.UNIVERSAL, Type.OID, false, oidToDer(value).getBytes());
const octets = (value: string) =>
  create(Class.UNIVERSAL, Type.OCTETSTRING, false, value);

/** An encrypted list of certificates that asks for `count` repetitions. Never decrypted. */
const encryptedCertificates = (count: number) =>
  sequence(
    oid(forge.pki.oids.encryptedData),
    create(Class.CONTEXT_SPECIFIC, 0, true, [
      sequence(
        integer(0),
        sequence(
          oid(forge.pki.oids.data),
          sequence(
            oid(forge.pki.oids['pbeWithSHAAnd3-KeyTripleDES-CBC']),
            sequence(octets('12345678'), integer(count)),
          ),
          create(Class.CONTEXT_SPECIFIC, 0, false, '0123456789abcdef'),
        ),
      ),
    ]),
  );

/** The same file, with another repetition count asked by one encrypted part. */
function withPartCount(part: 'certificates' | 'key', count: number): Buffer {
  const p12 = forge.asn1.fromDer(plain.toString('binary')) as any;
  const content = p12.value[1].value[1].value[0];
  const safes = forge.asn1.fromDer(content.value) as any;
  if (part === 'certificates') safes.value[0] = encryptedCertificates(count);
  else
    for (const safe of safes.value) {
      const data = safe.value[1].value[0];
      const bags = forge.asn1.fromDer(data.value) as any;
      const bag = bags.value[0];
      if (
        forge.asn1.derToOid(bag.value[0].value) !==
        forge.pki.oids.pkcs8ShroudedKeyBag
      )
        continue;
      bag.value[1].value[0].value[0].value[1].value[1] = integer(count);
      data.value = forge.asn1.toDer(bags).getBytes();
    }
  return signedWith(safes);
}

/** The same file with other contents, and a MAC that matches them: nothing else is wrong with it. */
function signedWith(safes: any): Buffer {
  const p12 = forge.asn1.fromDer(plain.toString('binary')) as any;
  const content = p12.value[1].value[1].value[0];
  content.value = forge.asn1.toDer(safes).getBytes();
  const mac = p12.value[2];
  const salt = mac.value[1].value;
  const key = (forge.pkcs12 as any).generateKey(
    PASSWORD,
    forge.util.createBuffer(salt),
    3,
    forge.asn1.derToInteger(mac.value[2].value),
    20,
  );
  const hmac = forge.hmac.create();
  hmac.start('sha1', key);
  hmac.update(content.value);
  mac.value[0].value[1].value = hmac.getMac().getBytes();
  return encode(p12);
}

/** Runs `work` while counting how often this thread could do something else. */
async function whileCountingTurns<T>(work: () => Promise<T>) {
  let turns = 0;
  const timer = setInterval(() => turns++, 10);
  try {
    return { outcome: await work().catch((e: unknown) => e as Error), turns };
  } finally {
    clearInterval(timer);
  }
}

describe('readCertificate', () => {
  it('opens a usual A1 the same way for every use', async () => {
    const [described, sefaz, nfse] = await Promise.all([
      parser.readP12(plain, PASSWORD, UPLOAD),
      openCertificate(plain, PASSWORD, WORKSPACE),
      readCertificate('nfse', plain, PASSWORD, STORED),
    ]);
    expect(described).toEqual(parser.parseP12(plain, PASSWORD));
    expect(described.p12Buffer).toBe(plain);
    expect(sefaz.cnpj).toBe(CNPJ);
    expect(sefaz.notAfter.getTime()).toBe(described.validUntil.getTime());
    expect(nfse.certPem).toBe(sefaz.certPem);
    expect(nfse.keyPem).toContain('PRIVATE KEY');
  });

  it('opens a file with the repetition count Firefox writes, and keeps answering meanwhile', async () => {
    const { keyPem, certPem } = await openCertificate(
      plain,
      PASSWORD,
      WORKSPACE,
    );
    useNativePbkdf2(); // Only to write the file sooner: the thread that reads it has its own.
    const p12 = forge.pkcs12.toPkcs12Asn1(
      forge.pki.privateKeyFromPem(keyPem),
      [forge.pki.certificateFromPem(certPem)],
      PASSWORD,
      { algorithm: 'aes256', count: 600_000 },
    );
    const { outcome, turns } = await whileCountingTurns(() =>
      parser.readP12(encode(p12), PASSWORD, UPLOAD),
    );
    expect(outcome).toMatchObject({ taxId: CNPJ });
    expect(turns).toBeGreaterThan(20);
  });

  it.each([
    ['the MAC', withMacCount],
    [
      'the certificates',
      (count: number) => withPartCount('certificates', count),
    ],
    ['the key', (count: number) => withPartCount('key', count)],
  ])(
    'refuses a count above the ceiling in %s, before deriving anything with it',
    async (_part, build) => {
      const file = build(MAX_KEY_DERIVATION_ITERATIONS + 1);
      // Called directly: if the count were used, this would take seconds.
      const start = performance.now();
      expect(() => parser.parseP12(file, PASSWORD)).toThrow(
        /iteration count is greater than the maximum/,
      );
      expect(performance.now() - start).toBeLessThan(1_000);
      await expect(
        parser.readP12(file, PASSWORD, UPLOAD),
      ).rejects.toBeInstanceOf(CertificateInvalidError);
      await expect(
        openCertificate(file, PASSWORD, WORKSPACE),
      ).rejects.toBeInstanceOf(CertificateLoadError);
      await expect(
        readCertificate('nfse', file, PASSWORD, STORED),
      ).rejects.toThrow();
    },
  );

  it('rebuilds the file faithfully (control of the test above)', () => {
    expect(parser.parseP12(withPartCount('key', 2048), PASSWORD).taxId).toBe(
      CNPJ,
    );
  });

  it('stops a file whose parts add up to too much work, and keeps answering meanwhile', async () => {
    const { keyPem } = await openCertificate(plain, PASSWORD, WORKSPACE);
    const heavy = (forge.pki as any).encryptPrivateKeyInfo(
      forge.pki.wrapRsaPrivateKey(
        forge.pki.privateKeyToAsn1(forge.pki.privateKeyFromPem(keyPem)),
      ),
      PASSWORD,
      { algorithm: '3des', count: 250_000 },
    );
    const bag = sequence(
      oid(forge.pki.oids.pkcs8ShroudedKeyBag),
      create(Class.CONTEXT_SPECIFIC, 0, true, [heavy]),
    );
    const file = signedWith(
      sequence(
        sequence(
          oid(forge.pki.oids.data),
          create(Class.CONTEXT_SPECIFIC, 0, true, [
            octets(
              forge.asn1
                .toDer(sequence(...Array.from({ length: 36 }, () => bag)))
                .getBytes(),
            ),
          ]),
        ),
      ),
    );
    const start = performance.now();
    const { outcome, turns } = await whileCountingTurns(() =>
      parser.readP12(file, PASSWORD, UPLOAD),
    );
    expect(outcome).toBeInstanceOf(CertificateInvalidError);
    expect((outcome as Error).message).toContain('took too long');
    expect(performance.now() - start).toBeLessThan(20_000);
    expect(turns).toBeGreaterThan(100);
  });

  it('never repeats the password or the file in an error', async () => {
    const wrong = 'outra-senha-ficticia';
    const errors = await Promise.all(
      [
        () => parser.readP12(plain, wrong, UPLOAD),
        () => openCertificate(plain, wrong, WORKSPACE),
        () => checkIcpBrasilChain(plain, wrong, UPLOAD),
        () => readCertificate('nfse', plain, wrong, STORED),
        () =>
          parser.readP12(Buffer.from('nao-e-um-certificado'), wrong, UPLOAD),
      ].map((read) =>
        read().then(
          () => {
            throw new Error('should have been refused');
          },
          (e: unknown) => e as Error,
        ),
      ),
    );
    for (const error of errors) {
      const text = JSON.stringify([
        error.name,
        error.message,
        error.stack,
        error.cause,
      ]);
      expect(text).not.toContain('should have been refused');
      expect(text).not.toContain(wrong);
      expect(text).not.toContain('nao-e-um-certificado');
      expect(text).not.toContain(plain.toString('base64').slice(0, 40));
    }
  });

  it('checks the ICP-Brasil chain in the thread too', async () => {
    await expect(checkIcpBrasilChain(plain, PASSWORD, UPLOAD)).rejects.toThrow(
      /not issued by an ICP-Brasil authority/,
    );
  });

  it('uses the same corrected node-forge everywhere, open-nfse included', () => {
    const versionFor = (from: string) => {
      const file = require.resolve('node-forge/package.json', {
        paths: [from],
      });
      return (JSON.parse(readFileSync(file, 'utf8')) as { version: string })
        .version;
    };
    const nfse = join(dirname(require.resolve('jest/package.json')), '..');
    const own = versionFor(__dirname);
    expect(versionFor(join(nfse, 'open-nfse', 'dist'))).toBe(own);
    const [major, minor] = own.split('.').map(Number);
    expect(major === 1 && minor >= 5).toBe(true);
  });
});

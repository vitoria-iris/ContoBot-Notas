import type { ConfigService } from '@nestjs/config';
import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import {
  CertificateLoadError,
  openCertificate,
} from '@/infra/external/nfe/sefaz/certificate-loader';
import type { CertificateResolver } from '@/modules/certificate/application/certificate-resolver';
import { SefazCadastroLookup } from './sefaz-cadastro-lookup';

jest.mock('@/infra/external/nfe/sefaz/certificate-loader', () => ({
  ...jest.requireActual<object>(
    '@/infra/external/nfe/sefaz/certificate-loader',
  ),
  openCertificate: jest.fn(),
}));

describe('SefazCadastroLookup', () => {
  const lookup = () =>
    new SefazCadastroLookup(
      { get: () => undefined } as unknown as ConfigService,
      {
        forCompany: () =>
          Promise.resolve({ pfxBuffer: Buffer.alloc(0), password: '' }),
      } as unknown as CertificateResolver,
    ).lookup('company', 'tenant', 'test', 'SP', '11222333000181');

  it('answers "no certificate" for one that cannot be used', async () => {
    jest
      .mocked(openCertificate)
      .mockRejectedValue(new CertificateLoadError('invalid PFX'));
    await expect(lookup()).resolves.toEqual({ kind: 'no_certificate' });
  });

  it('does not answer "no certificate" when the server could not open it now', async () => {
    const busy = new CertificateReadUnavailableError();
    jest.mocked(openCertificate).mockRejectedValue(busy);
    await expect(lookup()).rejects.toBe(busy);
  });
});

import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import { CertificateLoadError } from '@/infra/external/nfe/sefaz/certificate-loader';
import { CertificateNotFoundError } from '@/modules/certificate/domain/errors';
import {
  CERTIFICATE_NOT_FOUND,
  CERTIFICATE_UNUSABLE,
  certificateProblemOf,
} from './nfe-event-context';

describe('certificateProblemOf', () => {
  it('tells a missing certificate from an unusable one', () => {
    expect(certificateProblemOf(new CertificateNotFoundError('x')).code).toBe(
      CERTIFICATE_NOT_FOUND,
    );
    expect(certificateProblemOf(new CertificateLoadError('x')).code).toBe(
      CERTIFICATE_UNUSABLE,
    );
  });

  it('never turns a read the server could not do now into a final answer', () => {
    const busy = new CertificateReadUnavailableError();
    expect(() => certificateProblemOf(busy)).toThrow(busy);
  });
});

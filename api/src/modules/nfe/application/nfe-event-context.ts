import { Inject, Injectable } from '@nestjs/common';
import { CertificateReadUnavailableError } from '@/infra/certificate-reader/certificate-reader';
import { CertificateLoadError } from '@/infra/external/nfe/sefaz/certificate-loader';
import {
  CertificateExpiredError,
  CertificateInvalidError,
  CertificateNotFoundError,
} from '@/modules/certificate/domain/errors';
import { ProxyCertificateNotAllowedError } from '@/modules/certificate/domain/proxy-errors';
import { CompanyService } from '@/modules/company/application/company.service';
import { ICompanyNfeSettingsRepository } from '@/modules/company/domain/company-nfe-settings.repository';
import type { Uf } from '@/modules/fiscal-core/domain/ports/authority.port';
import type { LoadedCertificate } from '@/modules/fiscal-core/domain/ports/xml.port';
import type { ExecutionEnvironment } from '@/shared/domain/execution-environment';
import type { NfeIssuer } from '../domain/nfe-draft';
import { nfeCertificateProblem, nfeProductionDisabled } from './nfe-errors';
import { nfeIssuerOf } from './nfe-issuer';
import { NfeSefazAccess } from './nfe-sefaz-access';

/** Not written as `code:` literals: the web catalogue scans the API source for those. */
export const CERTIFICATE_NOT_FOUND = 'CERTIFICATE_NOT_FOUND';
export const CERTIFICATE_UNUSABLE = 'CERTIFICATE_UNUSABLE';
/** The server tried several times and could not open it. The certificate itself was not refused. */
export const CERTIFICATE_NOT_OPENED = 'CERTIFICATE_NOT_OPENED';

export interface CertificateProblem {
  code: string;
  message: string;
}

/**
 * What the customer reads when the company has no usable certificate. A read that could not be done
 * now says nothing about the certificate: it is thrown again, so the work is retried, not refused.
 */
export function certificateProblemOf(error: unknown): CertificateProblem {
  if (error instanceof CertificateReadUnavailableError) throw error;
  return error instanceof CertificateNotFoundError
    ? {
        code: CERTIFICATE_NOT_FOUND,
        message:
          'Cadastre o certificado digital da empresa neste ambiente para emitir',
      }
    : {
        code: CERTIFICATE_UNUSABLE,
        message:
          'O certificado digital da empresa está vencido ou inválido; envie outro',
      };
}

/** True when the error is about the certificate itself. Any other one may be a failure of ours. */
export function isCertificateProblem(error: unknown): boolean {
  return [
    CertificateNotFoundError,
    CertificateExpiredError,
    CertificateInvalidError,
    CertificateLoadError,
    ProxyCertificateNotAllowedError,
  ].some((type) => error instanceof type);
}

const MINUTE_MS = 60_000;
const CERTIFICATE_WAIT_MS = 7 * 24 * 60 * MINUTE_MS;

/**
 * When to try again a request that may already be at the SEFAZ and has no certificate to ask with:
 * the customer may still send another one, so it waits for days, not for a few tries. The pause grows
 * with the time already waited since `since`. `null`: waited long enough, it is left as it is.
 */
export function certificateRetryAt(
  since: Date,
  now: Date = new Date(),
): Date | null {
  const waited = now.getTime() - since.getTime();
  if (waited >= CERTIFICATE_WAIT_MS) return null;
  const pause = Math.min(30 * MINUTE_MS, Math.max(2 * MINUTE_MS, waited));
  return new Date(now.getTime() + pause);
}

const HOUR_MS = 60 * MINUTE_MS;

/**
 * When to look again for a certificate to send an off-line NFC-e, which waits for as long as it
 * takes: the consumer already has it. A new certificate sends it at once; this only covers the case
 * where that notice is lost, so after the first day the looks are far apart.
 */
export function offlineCertificateRetryAt(
  since: Date,
  now: Date = new Date(),
): Date {
  const waited = now.getTime() - since.getTime();
  const longest = waited < 24 * HOUR_MS ? 30 * MINUTE_MS : 3 * HOUR_MS;
  const pause = Math.min(longest, Math.max(2 * MINUTE_MS, waited));
  return new Date(now.getTime() + pause);
}

/**
 * What every fiscal event needs about the company: the issuer data (CNPJ, UF), the certificate
 * (decrypted in memory for one operation, never logged or queued) and the homologation-only gate.
 */
@Injectable()
export class NfeEventContext {
  constructor(
    private readonly companies: CompanyService,
    @Inject(ICompanyNfeSettingsRepository)
    private readonly settings: ICompanyNfeSettingsRepository,
    private readonly access: NfeSefazAccess,
  ) {}

  /** `NFE_PRODUCTION_ENABLED` keeps `tpAmb 1` closed: a `live` company is refused. */
  assertEnvironment(environment: ExecutionEnvironment): void {
    if (environment === 'live' && !this.access.productionEnabled())
      throw nfeProductionDisabled();
  }

  async issuer(
    companyId: string,
    tenantId: string,
    environment: ExecutionEnvironment,
  ): Promise<NfeIssuer & { uf: Uf }> {
    const company = await this.companies.findById(
      companyId,
      tenantId,
      environment,
    );
    const settings = await this.settings.find(companyId, tenantId);
    return nfeIssuerOf(company, settings);
  }

  /** For a request the customer is waiting for: a missing certificate is a 422 `configuration`. */
  async certificateForRequest(
    companyId: string,
    tenantId: string,
    environment: ExecutionEnvironment,
  ): Promise<LoadedCertificate> {
    try {
      return await this.access.certificate(companyId, tenantId, environment);
    } catch (error) {
      const problem = certificateProblemOf(error);
      throw nfeCertificateProblem(problem.code, problem.message);
    }
  }
}

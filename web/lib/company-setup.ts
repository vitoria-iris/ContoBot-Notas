import type { Certificate, Company } from "./types";

export type SetupKey = "address" | "municipalityCode" | "certificate";
export interface SetupItem { key: SetupKey; done: boolean; /** The API reports this as blocking (municipal registration only blocks live). */ blocking: boolean }
export interface CompanySetup { items: SetupItem[]; done: number; total: number; allDone: boolean }

/**
 * Checklist built from the API's `setupGaps` + `status`. The API decides what
 * blocks readiness; the address item is a recommendation only.
 */
export function companySetup(company: Company): CompanySetup {
  const gaps = company.setupGaps ?? [];
  const items: SetupItem[] = [
    { key: "address", done: Boolean(company.address.city && company.address.state), blocking: false },
    { key: "municipalityCode", done: /^\d{7}$/.test(company.municipalityCode ?? ""), blocking: gaps.includes("municipality_code") },
    { key: "certificate", done: !gaps.includes("certificate"), blocking: gaps.includes("certificate") },
  ];
  const done = items.filter((item) => item.done).length;
  return { items, done, total: items.length, allDone: done === items.length };
}

export interface CertificateSituation { kind: "none" | "expired" | "expiring" | "valid"; pending: boolean; validUntil?: string }
const EXPIRING_MS = 30 * 86_400_000;

/** One line about the certificate the company issues with; when the API points to none of the list, the one that lasts longer. */
export function certificateSituation(company: Company, certificates: Certificate[], now: number): CertificateSituation {
  const usable = certificates.filter((item) => item.status !== "revoked");
  const certificate = usable.find((item) => item.id === company.certificateId) ?? usable.toSorted((a, b) => Date.parse(b.validUntil) - Date.parse(a.validUntil))[0];
  if (!certificate) return { kind: "none", pending: company.setupGaps?.includes("certificate") ?? false };
  const left = Date.parse(certificate.validUntil) - now;
  const kind = certificate.status === "expired" || left < 0 ? "expired" : left < EXPIRING_MS ? "expiring" : "valid";
  return { kind, pending: kind !== "valid", validUntil: certificate.validUntil };
}

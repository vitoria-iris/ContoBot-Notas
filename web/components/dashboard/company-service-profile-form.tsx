"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { companies } from "@/lib/api";
import { mapIssues } from "@/lib/api-errors";
import type { Company, CompanyServiceTaxProfile, ServiceTaxProfileInput, WithholdingTax } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { ServiceCodeCombobox } from "@/components/ui/service-code-combobox";
import { FISCAL_REGIMES } from "./company-fiscal-profile-form";
import { useApiErrorText } from "@/lib/use-api-error";
import { Select } from "@/components/ui/select";
import { FiscalFormSection } from "./fiscal-form-section";

const RATE_KEYS: WithholdingTax[] = ["irrf", "pis", "cofins", "csll", "inss"];
const TEXT_FIELDS = ["name", "municipalServiceCode", "nbsCode", "cst", "classCode", "operationIndicator", "incidenceMunicipalityCode", "issRate", "effectiveFrom", "effectiveUntil", "classificationSource", "catalogVersion"] as const;
type TextField = (typeof TEXT_FIELDS)[number];
const asRate = (value: string) => value.trim().replace(",", ".");

export function CompanyServiceProfileForm({ company, profile, date, onSaved, onCancel }: {
  company: Company; profile: CompanyServiceTaxProfile | null; date: string;
  onSaved: (profile: CompanyServiceTaxProfile) => void; onCancel: () => void;
}) {
  const t = useTranslations("CompanyFiscal");
  const apiError = useApiErrorText();
  const [values, setValues] = useState<Record<TextField, string>>(() => Object.fromEntries(TEXT_FIELDS.map(key => [key, profile?.[key] ?? (key === "effectiveFrom" ? date : key === "classificationSource" ? "manual" : "")])) as Record<TextField, string>);
  const [code, setCode] = useState(profile?.serviceCode ?? company.defaultServiceCode ?? "");
  const [operationNature, setOperationNature] = useState<CompanyServiceTaxProfile["operationNature"]>(profile?.operationNature ?? "SERVICE");
  const [issTaxation, setIssTaxation] = useState<CompanyServiceTaxProfile["issTaxation"]>(profile?.issTaxation ?? null);
  const [issWithholding, setIssWithholding] = useState(profile?.issWithholdingDefault ?? false);
  const [withholdingPolicy, setWithholdingPolicy] = useState<CompanyServiceTaxProfile["withholdingPolicy"]>(profile?.withholdingPolicy ?? "UNKNOWN");
  const [rates, setRates] = useState<Partial<Record<WithholdingTax, string>>>(profile?.withholdingRates ?? {});
  const [regimes, setRegimes] = useState(profile?.regimeApplicability ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const busy = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  // Takes the person to the first field to fix.
  useEffect(() => { form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(); }, [issues]);
  const reject = (keys: string[], message: string) => { setError(t("form.fixFields")); setIssues(Object.fromEntries(keys.map(key => [key, message]))); };
  const set = (key: TextField, value: string) => setValues(previous => ({ ...previous, [key]: value }));
  const field = (key: TextField, { hint, ...options }: { hint?: string; type?: string; maxLength?: number; required?: boolean; autoFocus?: boolean; inputMode?: "numeric" | "decimal" } = {}) => <Field key={key} label={t(key)} hint={hint} error={issues[key]} required={options.required} optionalLabel={options.required ? undefined : t("form.optional")}>{props => <input {...props} className="field" value={values[key]} {...options} onChange={event => set(key, event.target.value)} />}</Field>;
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy.current) return;
    if (!values.name.trim() || !values.effectiveFrom) { reject([...(values.name.trim() ? [] : ["name"]), ...(values.effectiveFrom ? [] : ["effectiveFrom"])], t("form.requiredField")); return; }
    if (!/^\d{6}$/.test(code)) { reject(["serviceCode"], t("invalidCode")); return; }
    if (values.effectiveUntil && values.effectiveUntil <= values.effectiveFrom) { reject(["effectiveUntil"], t("invalidDate")); return; }
    if (values.incidenceMunicipalityCode && !/^\d{7}$/.test(values.incidenceMunicipalityCode)) { reject(["incidenceMunicipalityCode"], t("invalidMunicipality")); return; }
    const blankCodes = (["cst", "classCode", "operationIndicator"] as const).filter(key => !values[key].trim());
    if (blankCodes.length > 0 && blankCodes.length < 3) { reject(blankCodes, t("classificationIncomplete")); return; }
    const withholdingRates = Object.fromEntries(RATE_KEYS.flatMap(key => rates[key]?.trim() ? [[key, asRate(rates[key] ?? "")]] : []));
    const percentages = [...(values.issRate.trim() ? [["issRate", asRate(values.issRate)]] : []), ...Object.entries(withholdingRates).map(([key, value]) => [`withholdingRates.${key}`, value])];
    const wrongRates = percentages.filter(([, value]) => !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 100).map(([key]) => key);
    if (wrongRates.length > 0) { reject(wrongRates, t("invalidRate")); return; }
    if (withholdingPolicy === "CONFIGURED" && Object.keys(withholdingRates).length === 0) { reject(["withholdingPolicy"], t("missingRates")); return; }
    const optional = (key: TextField) => values[key].trim() || null;
    const input: ServiceTaxProfileInput = {
      name: values.name.trim(), serviceCode: code, operationNature, municipalServiceCode: optional("municipalServiceCode"), nbsCode: optional("nbsCode"), cst: optional("cst"), classCode: optional("classCode"), operationIndicator: optional("operationIndicator"),
      incidenceMunicipalityCode: optional("incidenceMunicipalityCode"), issTaxation, issRate: values.issRate.trim() ? asRate(values.issRate) : null,
      issWithholdingDefault: issWithholding, withholdingPolicy, withholdingRates, regimeApplicability: regimes,
      effectiveFrom: values.effectiveFrom, effectiveUntil: optional("effectiveUntil"), classificationSource: values.classificationSource.trim() || "manual", catalogVersion: optional("catalogVersion"),
    };
    busy.current = true; setSaving(true); setError(null); setIssues({});
    try {
      const saved = profile ? await companies.updateServiceTaxProfile(company.id, profile.id, input) : await companies.createServiceTaxProfile(company.id, input);
      onSaved(saved);
    } catch (cause) {
      const mapping = Object.fromEntries([...TEXT_FIELDS, "serviceCode", "issTaxation", "withholdingPolicy", ...RATE_KEYS.map(key => `withholdingRates.${key}`)].map(key => [key, key]));
      setIssues(mapIssues(cause, mapping, (_code, fallback) => fallback));
      setError(apiError(cause, t("saveFailure")));
    } finally { busy.current = false; setSaving(false); }
  }
  return <form ref={form} onSubmit={submit} className="flex flex-col gap-5 rounded-cb-m border border-border-strong p-4 sm:p-5" aria-label={t("servicesTitle")} aria-busy={saving}>
    <fieldset disabled={saving} className="flex min-w-0 flex-col gap-5">
      <FiscalFormSection title={t("form.service")} hint={t("form.serviceHint")}>
        {field("name", { required: true, maxLength: 120, autoFocus: true, hint: t("form.nameHint") })}
        <Field label={t("serviceCode")} required error={issues.serviceCode}>{props => <ServiceCodeCombobox {...props} value={code} onChange={setCode} />}</Field>
        <Field label={t("operationNature")}>{props => <Select {...props} value={operationNature} onChange={event => setOperationNature(event.target.value as CompanyServiceTaxProfile["operationNature"])}>{(["SERVICE", "GOODS", "MIXED", "PARTNER_SALON"] as const).map(value => <option key={value} value={value}>{t(`operations.${value}`)}</option>)}</Select>}</Field>
        {field("municipalServiceCode", { maxLength: 20, hint: t("form.municipalCodeHint") })}
      </FiscalFormSection>
      <FiscalFormSection title={t("form.period")} hint={t("form.periodHint")}>
        {field("effectiveFrom", { required: true, type: "date" })}
        {field("effectiveUntil", { type: "date", hint: t("form.untilHint") })}
      </FiscalFormSection>
      <FiscalFormSection title={t("form.iss")} hint={t("form.issHint")}>
        <Field label={t("issTaxation")} error={issues.issTaxation}>{props => <Select {...props} value={issTaxation ?? ""} onChange={event => setIssTaxation((event.target.value || null) as CompanyServiceTaxProfile["issTaxation"])}><option value="">{t("missing")}</option>{(["NORMAL", "FIXED", "EXEMPT"] as const).map(value => <option key={value} value={value}>{t(`iss.${value}`)}</option>)}</Select>}</Field>
        {field("issRate", { maxLength: 10, inputMode: "decimal", hint: t("form.rateHint") })}
        {field("incidenceMunicipalityCode", { maxLength: 7, inputMode: "numeric", hint: t("form.municipalityHint") })}
        <label className="choice text-sm sm:col-span-2"><input type="checkbox" checked={issWithholding} onChange={event => setIssWithholding(event.target.checked)} />{t("issWithholdingDefault")}</label>
      </FiscalFormSection>
      <FiscalFormSection title={t("form.withholding")} hint={t("form.withholdingHint")}>
        <Field label={t("withholdingPolicy")} error={issues.withholdingPolicy}>{props => <Select {...props} value={withholdingPolicy} onChange={event => setWithholdingPolicy(event.target.value as CompanyServiceTaxProfile["withholdingPolicy"])}>{(["UNKNOWN", "NONE_CONFIRMED", "CONFIGURED"] as const).map(value => <option key={value} value={value}>{t(`withholding.${value}`)}</option>)}</Select>}</Field>
        {withholdingPolicy === "CONFIGURED" && <fieldset className="grid grid-cols-2 gap-3 sm:col-span-2 sm:grid-cols-5"><legend className="field-label mb-3">{t("withholdingRates")}</legend>{RATE_KEYS.map(key => <Field key={key} label={`${key.toUpperCase()} (%)`} error={issues[`withholdingRates.${key}`]}>{props => <input {...props} className="field" inputMode="decimal" maxLength={10} value={rates[key] ?? ""} onChange={event => setRates(previous => ({ ...previous, [key]: event.target.value }))} />}</Field>)}</fieldset>}
      </FiscalFormSection>
      <FiscalFormSection title={t("form.ibs")} hint={t("form.ibsHint")}>
        {field("nbsCode", { maxLength: 9, inputMode: "numeric", hint: t("form.digits", { count: 9 }) })}
        {field("cst", { maxLength: 3, inputMode: "numeric", hint: t("form.digits", { count: 3 }) })}
        {field("classCode", { maxLength: 6, inputMode: "numeric", hint: t("form.digits", { count: 6 }) })}
        {field("operationIndicator", { maxLength: 6, inputMode: "numeric", hint: t("form.digits", { count: 6 }) })}
      </FiscalFormSection>
      <FiscalFormSection title={t("regimeApplicability")} hint={t("form.regimesHint")}>
        {(FISCAL_REGIMES as typeof regimes).concat(regimes.filter(value => !FISCAL_REGIMES.includes(value))).map(value => <label key={value} className="choice text-sm"><input type="checkbox" checked={regimes.includes(value)} onChange={event => setRegimes(previous => event.target.checked ? [...previous, value] : previous.filter(item => item !== value))} />{t(`regimes.${value}`)}</label>)}
      </FiscalFormSection>
    </fieldset>
    <details><summary className="cursor-pointer py-2 text-sm underline">{t("advanced")}</summary><fieldset disabled={saving} className="mt-3 grid gap-4 sm:grid-cols-2">{field("classificationSource", { maxLength: 30 })}{field("catalogVersion", { maxLength: 40 })}</fieldset></details>
    {error && <p role="alert" className="banner banner-danger">{error}</p>}
    <div className="flex flex-wrap justify-end gap-3"><Button disabled={saving} onClick={onCancel}>{t("cancel")}</Button><Button type="submit" variant="accent" loading={saving}>{t("saveService")}</Button></div>
  </form>;
}

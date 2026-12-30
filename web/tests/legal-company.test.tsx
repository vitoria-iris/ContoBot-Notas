import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { COMPANY_NAME, COMPANY_TAX_ID } from "@/lib/company";
import en from "@/messages/en.json";
import pt from "@/messages/pt.json";

vi.mock("next-intl/server", () => ({
  getTranslations: async ({ locale, namespace }: { locale: string; namespace: "Terms" }) =>
    createTranslator({ locale, messages: (locale === "pt" ? pt : en) as typeof pt, namespace }),
}));

const { LegalDocument, legalMetadata } = await import("@/components/legal/legal-document");

describe.each(["pt", "en"] as const)("the company in the legal texts (%s)", (locale) => {
  it.each(["Terms", "Privacy", "Dpa"] as const)("%s names the responsible company and its CNPJ", async (namespace) => {
    const html = renderToStaticMarkup(await LegalDocument({ locale, namespace }));
    expect(html).toContain(`${COMPANY_NAME}, CNPJ ${COMPANY_TAX_ID}`);
    expect(html).not.toMatch(/\{\w+\}/);
    expect(html).not.toMatch(/Greenflow/i);
    const { description } = await legalMetadata(locale, namespace);
    expect(description).toBeTruthy();
    expect(description).not.toContain("{");
  });
});

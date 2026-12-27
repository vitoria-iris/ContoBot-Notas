import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import { buildLlmsFull, buildLlmsTxt } from "@/lib/llms";
import { getDocsTree } from "@/lib/docs/registry";

const WEB = join(__dirname, "..");
const read = (path: string) => readFileSync(join(WEB, path), "utf8");

/** Every corvo.tech URL that the site actually serves. */
const knownUrls = async () =>
  new Set([
    ...(await sitemap()).map((entry) => entry.url),
    "https://notas.contobot.com.br/openapi.json",
    "https://notas.contobot.com.br/llms.txt",
    "https://notas.contobot.com.br/llms-full.txt",
    "https://notas.contobot.com.br/pt/llms.txt",
    "https://notas.contobot.com.br/pt/llms-full.txt",
    "https://notas.contobot.com.br/sitemap.xml",
    "https://notas.contobot.com.br/robots.txt",
  ]);

const siteLinks = (text: string) =>
  [...text.matchAll(/https:\/\/notas\.contobot\.com\.br(\/[^\s)`"'<>]*)?/g)]
    .map((match) => match[0].replace(/[.,;:]+$/, ""))
    .filter((url) => !url.includes("/login") && url !== "https://notas.contobot.com.br");

describe("links in the generated llms.txt and llms-full.txt", () => {
  for (const locale of ["en", "pt"] as const) {
    it(`only point to pages that exist in ${locale}`, async () => {
      const known = await knownUrls();
      const text = buildLlmsTxt(locale) + buildLlmsFull(locale);
      const dead = [...new Set(siteLinks(text))].filter((url) => !known.has(url));
      expect(dead).toEqual([]);
    });
  }
});

describe("issuance status code", () => {
  it("never shows 201 for POST /v1/invoices on the landing: issuance is asynchronous (202)", () => {
    const landing = readdirSync(join(__dirname, "..", "components/landing"))
      .filter((file) => file.endsWith(".tsx"))
      .map((file) => read(`components/landing/${file}`))
      .join("\n");
    expect(landing).not.toMatch(/POST \/v1\/invoices\s*<span[^>]*>201</);
  });
});

describe("tax regimes", () => {
  it("does not promise regimes other than MEI and Simples Nacional (the API answers 422)", () => {
    for (const locale of ["en", "pt"] as const) {
      expect(JSON.stringify(getDocsTree(locale)!.home.blocks)).not.toMatch(/other regimes|outros regimes/);
    }
    for (const locale of ["en", "pt"] as const) expect(buildLlmsTxt(locale)).not.toMatch(/regimes need|first; other regimes|regimes precisam/);
    expect(buildLlmsTxt("en")).toContain("MEI and Simples Nacional only");
    expect(buildLlmsTxt("pt")).toContain("só MEI e Simples Nacional");
  });
});

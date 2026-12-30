import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");

// Vulnerability and conduct reports go to ContoBot, never to the project this code came from.
describe("vulnerability and conduct report contact", () => {
  it.each([
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    ".github/ISSUE_TEMPLATE/config.yml",
    "web/app/[locale]/security/page.tsx",
  ])("%s points to admin@contobot.com.br", (path) => {
    const text = read(path);
    expect(text).toContain("admin@contobot.com.br");
    expect(text).not.toMatch(/contato@|security\/advisories/);
  });

  it.each(["pt", "en"])("the %s security page text gives the same address", (locale) => {
    const messages = JSON.parse(read(`web/messages/${locale}.json`));
    expect(messages.Security.disclosures.reporting.description).toContain("admin@contobot.com.br");
  });
});

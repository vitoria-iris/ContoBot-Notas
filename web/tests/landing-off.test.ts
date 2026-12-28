import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { buildLlmsFull, buildLlmsTxt } from "@/lib/llms";
import en from "@/messages/en.json";
import pt from "@/messages/pt.json";
import { proxy } from "@/proxy";

const ORIGIN = "https://notas.contobot.com.br";
const run = (path: string, userAgent = "") =>
  proxy(new NextRequest(`${ORIGIN}${path}`, { headers: { "user-agent": userAgent } }));

afterEach(() => vi.unstubAllEnvs());

describe("SITE_LANDING=off", () => {
  for (const path of ["/", "/pt", "/en", "/pt/", "/pt/pricing", "/pricing", "/pt/blog/um-post", "/blog", "/en/integrations/x", "/pt/start", "/start"]) {
    it(`${path} goes to the app`, () => {
      vi.stubEnv("SITE_ACCESS_MODE", "open");
      vi.stubEnv("SITE_LANDING", "off");
      const response = run(path);
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(`${ORIGIN}/app`);
    });
  }

  it("crawlers go to the app too", () => {
    vi.stubEnv("SITE_LANDING", "off");
    expect(run("/", "Googlebot").headers.get("location")).toBe(`${ORIGIN}/app`);
  });

  for (const path of ["/app", "/login", "/pt/terms", "/pt/privacy", "/pt/docs", "/mcp/authorize"]) {
    it(`${path} still opens`, () => {
      vi.stubEnv("SITE_ACCESS_MODE", "open");
      vi.stubEnv("SITE_LANDING", "off");
      expect(run(path).headers.get("location")).toBeNull();
    });
  }

  it("without the variable the landing page stays", () => {
    vi.stubEnv("SITE_ACCESS_MODE", "open");
    expect(run("/pt").headers.get("location")).toBeNull();
  });
});

/** The plans, prices and free notes Corvo sells. ContoBot has its own, in the panel. */
const CORVO_OFFER = /5990|59,90|0,99|0\.99|\bEscala\b|30% (de desconto|off)|notas (são )?grátis|free invoices|invoices are free|\/pricing/;

describe("Corvo plans and prices", () => {
  for (const locale of ["pt", "en"] as const) {
    it(`llms.txt and llms-full.txt leave them out with the landing off (${locale})`, () => {
      vi.stubEnv("SITE_LANDING", "off");
      expect(buildLlmsTxt(locale)).not.toMatch(CORVO_OFFER);
      expect(buildLlmsFull(locale)).not.toMatch(CORVO_OFFER);
    });
  }

  it("the Terms do not state them", () => {
    for (const messages of [pt, en]) expect(JSON.stringify(messages.Terms)).not.toMatch(CORVO_OFFER);
  });
});

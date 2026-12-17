import { defineRouting } from "next-intl/routing";

export const routing = defineRouting({
  locales: ["en", "pt"],
  defaultLocale: "pt",
  // The proxy uses the saved choice or Portuguese at the root.
  localeDetection: false,
  // hreflang lives in the HTML and the sitemap (lib/seo.ts); a Link header would duplicate it.
  alternateLinks: false,
});

/** Only a locale we serve is accepted (cookie, header or path); anything else is the default. */
export function resolveLocale(value: string | null | undefined): (typeof routing.locales)[number] {
  return (routing.locales as readonly string[]).includes(value ?? "")
    ? (value as (typeof routing.locales)[number])
    : routing.defaultLocale;
}

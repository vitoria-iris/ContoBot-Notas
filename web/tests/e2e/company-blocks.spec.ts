import { expect, test, type Page } from "@playwright/test";
import { company as baseCompany, session } from "../fixtures";

const company = { ...baseCompany, taxRegime: "SIMPLES_NACIONAL", environment: "live", status: "ready", setupGaps: [], certificateId: "cert-1", dpsSeries: "2", municipalityAgreement: { status: "active" } };
const nfe = { stateRegistration: "110042490114", taxRegime: "Simples Nacional", defaultSeries: 1, nfceDefaultSeries: 1, defaultNatOp: "Venda", defaultCsosn: "102", pCredSN: null, missing: [], readiness: { status: "ready", ready: true, registrations: [], stateRegistration: "110042490114" } };

/** `slow`: the NF-e and fiscal blocks answer late and with something pending, so they grow after the scroll. */
async function open(page: Page, hash = "", slow = false) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: "http://localhost:4100" }]);
  await page.clock.setFixedTime(new Date("2026-12-10T15:00:00Z"));
  await page.route("**/api/proxy/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/proxy/v1", "");
    const data: Record<string, unknown> = {
      "/auth/session": { ...session, permissions: [...session.permissions, "nfe.documents.view", "nfe.documents.manage", "nfe.documents.issue"] },
      "/companies/company-1": company,
      "/companies/company-1/certificates": [{ id: "cert-1", companyId: "company-1", serialNumber: "1", issuer: "AC", subject: "EXAMPLE LTDA", fingerprint: "f", validFrom: "2026-05-10T12:00:00Z", validUntil: "2027-05-10T12:00:00Z", status: "active", purpose: "company", createdAt: "2026-05-10T12:00:00Z" }],
      "/companies/company-1/fiscal-profile": [{ id: "p1", companyId: "company-1", tenantId: "tenant-1", taxRegime: "SIMPLES_NACIONAL", simpleNational: true, specialTaxRegime: null, ibsCbsRegularOption: false, ibsCbsRegularFrom: null, validFrom: "2020-01-01", validUntil: null, reviewStatus: "approved", reviewedAt: null, source: "company_api", createdAt: "2026-01-01" }],
      "/companies/company-1/service-tax-profiles": [],
      "/companies/company-1/dps-sequence": { series: "2", lastNumber: 41 },
      "/companies/company-1/nfe-settings": nfe,
    };
    if (slow && /fiscal-profile|nfe-settings/.test(path)) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      (data["/companies/company-1/fiscal-profile"] as { reviewStatus: string }[])[0].reviewStatus = "unreviewed";
      data["/companies/company-1/nfe-settings"] = { ...nfe, stateRegistration: null, missing: ["state_registration"] };
    }
    if (path in data) return route.fulfill({ json: { data: data[path] } });
    return route.fulfill({ status: 404, json: { message: `Not mocked: ${path}` } });
  });
  await page.goto(`/app/companies/company-1${hash}`);
  await expect(page.getByRole("button", { name: "Company details" })).toHaveAttribute("aria-expanded", "true");
}

test("the blocks open and close with Enter and Space", async ({ page }) => {
  await open(page);
  const certificates = page.getByRole("button", { name: "Certificates", exact: true });
  await expect(certificates).toHaveAttribute("aria-expanded", "false");
  await certificates.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#certificado-content")).toBeVisible();
  await page.keyboard.press("Space");
  await expect(page.locator("#certificado-content")).toBeHidden();
  // The next stop of the Tab key is the button beside, not something inside the closed content.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Upload certificate" })).toBeFocused();
});

for (const id of ["certificado", "fiscal", "numeracao", "nfe", "marketplaces"]) {
  test(`#${id} opens the block and brings its header into view`, async ({ page }) => {
    await open(page, `#${id}`);
    await expect(page.locator(`#${id}-content`)).toBeVisible();
    await expect(page.locator(`#${id}-title`)).toBeInViewport();
  });
}

test("stays on the linked block while the ones above load and open", async ({ page }) => {
  await open(page, "#marketplaces", true);
  await expect(page.locator("#configuracao-fiscal-content")).toBeVisible();
  await expect(page.locator("#nfe-content")).toBeVisible();
  await expect.poll(async () => Math.round((await page.locator("#marketplaces").boundingBox())!.y)).toBeLessThan(200);
});

test("the link inside the NF-e block opens the advanced mode", async ({ page }) => {
  await open(page, "#nfe");
  await page.locator("#nfe-content a[href$='#fiscal']").click();
  await expect(page.locator("#fiscal-content")).toBeVisible();
  await expect(page.locator("#fiscal-title")).toBeInViewport();
});

test("fits a 320 px screen with every block open", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page);
  for (const toggle of await page.locator("h2 > button[aria-expanded]").all()) {
    expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  }
  await expect(page.locator("h2 > button[aria-expanded=false]")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

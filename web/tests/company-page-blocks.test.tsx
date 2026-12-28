// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CompanyDetailPage from "@/app/(dashboard)/app/companies/[id]/page";
import messages from "@/messages/pt.json";

const mocks = vi.hoisted(() => ({
  company: {} as Record<string, unknown>, certs: [] as unknown[], profiles: [] as unknown[], services: [] as unknown[], sends: [] as unknown[],
  proxyMode: false, nfe: {} as Record<string, unknown>, setSeries: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "c1" }), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest} onClick={(event) => event.preventDefault()}>{children}</a> }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ can: () => true, fiscalEnvironment: "live" }) }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  companies: {
    get: async () => mocks.company, update: vi.fn(), delete: vi.fn(), setDpsSeries: mocks.setSeries,
    fiscalProfiles: async () => mocks.profiles, serviceTaxProfiles: async () => mocks.services,
    dpsSequence: async () => ({ series: "2", lastNumber: 41 }),
    meiLimit: async () => ({ applicable: true, year: 2026, limit: 81000, toleranceLimit: 97200, proportional: false, openingDate: null, revenue: { total: 40500, corvo: 40500, portal: 0, manual: 0 }, remaining: 40500, percentUsed: 50, status: "ok" }),
  },
  certificates: { list: async () => ({ items: mocks.certs, hasMore: false, nextCursor: null }), delete: vi.fn() },
  tenantSettings: { get: async () => ({ proxyMode: mocks.proxyMode, proxyModeAvailable: true, defaultDpsSeries: null, effectiveDefaultDpsSeries: "2" }) },
  officeCertificates: { list: async () => [] },
  nfeMarketplaces: { list: async () => [] },
  invoicePackages: { accountant: async () => ({ email: null }), accountantSends: async () => mocks.sends },
}));
vi.mock("@/lib/nfe", async (original) => ({ ...(await original<typeof import("@/lib/nfe")>()), getNfeSettings: async () => mocks.nfe }));
vi.mock("@/components/companies/municipality-agreement-notice", () => ({ MunicipalityAgreementNotice: () => null }));

const base = { id: "c1", tenantId: "t1", legalName: "Padaria Exemplo Ltda", taxId: "11222333000181", taxRegime: "SIMPLES_NACIONAL", simpleNational: true, environment: "live", municipalityCode: "3550308", address: { city: "São Paulo", state: "SP" }, status: "ready", setupGaps: [], dpsSeries: "2", certificateId: "cert-1", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const cert = (validUntil: string, over = {}) => ({ id: "cert-1", companyId: "c1", serialNumber: "1", issuer: "AC", subject: "PADARIA EXEMPLO", fingerprint: "f", validFrom: "2026-01-01", validUntil, status: "active", purpose: "company", createdAt: "2026-01-01", ...over });
const profile = (over = {}) => ({ id: "p1", companyId: "c1", tenantId: "t1", taxRegime: "SIMPLES_NACIONAL", simpleNational: true, specialTaxRegime: null, ibsCbsRegularOption: false, ibsCbsRegularFrom: null, validFrom: "2020-01-01", validUntil: null, reviewStatus: "approved", reviewedAt: null, source: "company_api", createdAt: "2026-01-01", ...over });

const block = (name: string) => screen.getByRole("button", { name });
const isOpen = (name: string) => block(name).getAttribute("aria-expanded") === "true";
const summary = (name: string) => document.getElementById(block(name).getAttribute("aria-describedby")!)!.textContent;
const waitSummary = (name: string, text: string) => waitFor(() => expect(summary(name)).toBe(text));
const renderPage = async () => {
  render(<NextIntlClientProvider locale="pt" messages={messages}><CompanyDetailPage /></NextIntlClientProvider>);
  await screen.findByRole("button", { name: "Dados da empresa" });
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-10T15:00:00Z"), toFake: ["Date"] });
  Element.prototype.scrollIntoView = vi.fn();
  window.history.replaceState(null, "", "/app/companies/c1");
  Object.assign(mocks, {
    company: base, certs: [cert("2027-05-10T12:00:00Z")], profiles: [profile()], services: [], sends: [], proxyMode: false,
    nfe: { stateRegistration: "110042490114", taxRegime: "Simples Nacional", defaultSeries: 1, nfceDefaultSeries: 1, defaultNatOp: "Venda", defaultCsosn: "102", pCredSN: null, missing: [], readiness: { status: "ready", ready: true, registrations: [], stateRegistration: "110042490114" } },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("Blocks of the company page", () => {
  it("opens only the company details when nothing is pending, and sums up each block", async () => {
    await renderPage();
    await waitSummary("Configuração fiscal", "Simples Nacional, confirmado");
    await waitSummary("Número da nota (DPS)", "Próximo número: 42 (série 2)");
    await waitSummary("NF-e", "Pronta para emitir");
    await waitSummary("Marketplaces", "Nenhum cadastrado");
    await waitSummary("Pacote mensal para o contador", "Envio desligado");
    expect(summary("Certificados")).toBe("Válido até 10/05/2027");
    expect(summary("Dados da empresa")).toBe("Simples Nacional · São Paulo SP");
    const open = screen.getAllByRole("button", { expanded: true }).map((item) => item.getAttribute("aria-labelledby"));
    expect(open).toEqual(["dados-empresa-title"]);
  });

  it("shows the blocks in the agreed order", async () => {
    mocks.company = { ...base, taxRegime: "MEI", setupGaps: ["certificate"], status: "pending_setup" };
    mocks.proxyMode = true;
    await renderPage();
    await screen.findByRole("heading", { name: "Teto do MEI em 2026" });
    await screen.findByRole("heading", { name: "Certificado para emitir" });
    const titles = screen.getAllByRole("heading", { level: 2 }).map((item) => item.querySelector("[id$=-title]")?.textContent ?? item.textContent);
    expect(titles).toEqual(["Finalize a configuração", "Dados da empresa", "Configuração fiscal", "Modo avançado (contador)", "Certificados", "Certificado para emitir", "Série", "Número da nota (DPS)", "NF-e", "Marketplaces", "Teto do MEI em 2026", "Pacote mensal para o contador"]);
  });

  it("keeps the setup checklist always open, with no button to collapse it", async () => {
    mocks.company = { ...base, status: "pending_setup", setupGaps: ["certificate"], certificateId: null };
    mocks.certs = [];
    await renderPage();
    expect(screen.queryByRole("button", { name: "Finalize a configuração" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Finalize a configuração" }).closest("[hidden]")).toBeNull();
    expect([summary("Certificados"), isOpen("Certificados")]).toEqual(["Nenhum certificado", true]);
  });

  it.each([
    ["2026-12-20T12:00:00Z", "active", "Vence em menos de 30 dias"],
    ["2026-12-01T12:00:00Z", "active", "Venceu em 01/12/2026"],
    ["2026-12-01T12:00:00Z", "expired", "Venceu em 01/12/2026"],
  ])("opens the certificates when they need attention (%s, %s)", async (validUntil, status, text) => {
    mocks.certs = [cert(validUntil, { status })];
    await renderPage();
    expect([summary("Certificados"), isOpen("Certificados")]).toEqual([text, true]);
  });

  it("sums up the certificate the company issues with, not an older one", async () => {
    mocks.certs = [cert("2026-12-01T12:00:00Z", { id: "old", status: "expired" }), cert("2027-05-10T12:00:00Z")];
    await renderPage();
    expect([summary("Certificados"), isOpen("Certificados")]).toEqual(["Válido até 10/05/2027", false]);
  });

  it("opens the fiscal block when the regime is not confirmed", async () => {
    mocks.profiles = [profile({ reviewStatus: "unreviewed" })];
    await renderPage();
    await waitSummary("Configuração fiscal", "Falta confirmar o regime");
    expect([isOpen("Configuração fiscal"), isOpen("Modo avançado (contador)")]).toEqual([true, false]);
  });

  it("counts the Simples service as pending from 01/01/2027 in Brazil, not one minute before", async () => {
    vi.setSystemTime(new Date("2027-01-01T02:59:00Z"));
    await renderPage();
    await waitSummary("Configuração fiscal", "Simples Nacional, confirmado");
    expect(isOpen("Configuração fiscal")).toBe(false);
    cleanup();
    vi.setSystemTime(new Date("2027-01-01T03:00:00Z"));
    await renderPage();
    await waitSummary("Configuração fiscal", "Falta informar o serviço");
    expect(isOpen("Configuração fiscal")).toBe(true);
  });

  it("opens the NF-e block when something is missing, and the last failed send to the accountant", async () => {
    mocks.nfe = { ...mocks.nfe, stateRegistration: null, missing: ["state_registration"] };
    mocks.sends = [{ id: "s1", month: "2026-11", recipient: "a@example.com", invoiceCount: 1, totalCents: 1, status: "failed", trigger: "scheduled", createdAt: "2026-12-01T12:00:00Z" }];
    await renderPage();
    await waitSummary("NF-e", "Faltam dados para emitir");
    await waitSummary("Pacote mensal para o contador", "O último envio falhou");
    expect([isOpen("NF-e"), isOpen("Pacote mensal para o contador")]).toEqual([true, true]);
  });

  it.each([["certificado", "Certificados"], ["certificado-escritorio", "Certificado para emitir"], ["fiscal", "Modo avançado (contador)"], ["numeracao", "Número da nota (DPS)"], ["nfe", "NF-e"], ["marketplaces", "Marketplaces"]])("opens the right block by the link #%s", async (id, name) => {
    mocks.proxyMode = true;
    window.history.replaceState(null, "", `/app/companies/c1#${id}`);
    await renderPage();
    await screen.findByRole("button", { name });
    await waitFor(() => expect(isOpen(name)).toBe(true));
    await waitFor(() => expect(vi.mocked(Element.prototype.scrollIntoView).mock.instances.map((item) => (item as unknown as HTMLElement).id)).toEqual([id]));
  });

  it("opens the advanced mode by the link inside the NF-e block", async () => {
    await renderPage();
    fireEvent.click(await screen.findByText("Mudar o regime da empresa"));
    expect(isOpen("Modo avançado (contador)")).toBe(true);
  });

  it("does not toggle the certificates with the upload button", async () => {
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Enviar certificado" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(document.getElementById("certificado-content")!.hidden).toBe(true);
  });

  it("keeps the typed state registration, and the one in the company details, after collapsing", async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByTestId("company-ie").textContent).toBe("110042490114"));
    fireEvent.click(block("NF-e"));
    const input = () => screen.getByLabelText(/Inscrição estadual \(IE\)/) as HTMLInputElement;
    fireEvent.change(input(), { target: { value: "999" } });
    fireEvent.click(block("NF-e"));
    fireEvent.click(block("Dados da empresa"));
    fireEvent.click(block("NF-e"));
    expect(input().value).toBe("999");
    expect(screen.getByTestId("company-ie").textContent).toBe("110042490114");
  });

  it("keeps the numbering and series blocks open after the series is saved", async () => {
    mocks.proxyMode = true;
    mocks.setSeries.mockResolvedValue({ series: "00003" });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Série" }));
    fireEvent.click(block("Número da nota (DPS)"));
    fireEvent.change(screen.getByLabelText("Série da DPS"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar série" }));
    await waitSummary("Série", "Série 3");
    expect([isOpen("Série"), isOpen("Número da nota (DPS)")]).toEqual([true, true]);
  });

  it("shows the advanced mode without a second title or numbers", async () => {
    await renderPage();
    fireEvent.click(block("Modo avançado (contador)"));
    await screen.findByRole("heading", { level: 3, name: "Perfil fiscal" });
    expect(screen.getAllByText("Configuração fiscal")).toHaveLength(1);
    expect(screen.queryByText("01")).toBeNull();
  });
});

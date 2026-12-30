// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnconfirmedInvoices } from "@/components/admin/unconfirmed-invoices";
import type { PlatformUnconfirmedInvoice } from "@/lib/platform-admin";
import { ApiError } from "@/lib/api";
import messages from "@/messages/pt.json";

const mocks = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock("@/lib/platform-admin", async (original) => ({ ...(await original<typeof import("@/lib/platform-admin")>()), platformAdmin: { closeUnconfirmed: mocks.close } }));

const t = messages.Admin.unconfirmed;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const invoice = (over: Partial<PlatformUnconfirmedInvoice> = {}): PlatformUnconfirmedInvoice => ({
  invoiceId: "inv-1", tenantId: "t-1", userId: "u-1", environment: "live", taxId: "11222333000181", dpsSeries: "1", dpsNumber: 7,
  competenceDate: "2026-12-01", amount: 100, reviewSince: "2026-12-05T10:00:00Z", closableAt: "2026-12-06T10:00:00Z", lastMessage: null, ...over,
});
const renderIt = (items: PlatformUnconfirmedInvoice[]) =>
  render(<NextIntlClientProvider locale="pt" messages={messages}><UnconfirmedInvoices items={items} /></NextIntlClientProvider>);
const confirm = () => fireEvent.click(Array.from(screen.getByRole("dialog").querySelectorAll("button")).find((b) => b.textContent === t.confirm)!);
const openDialog = async () => { fireEvent.click(screen.getByRole("button", { name: t.close })); await screen.findByRole("dialog"); };
const fill = (reason: string) => fireEvent.change(screen.getByLabelText(/Motivo/), { target: { value: reason } });

beforeEach(() => { vi.clearAllMocks(); vi.spyOn(Date, "now").mockReturnValue(NOW); mocks.close.mockResolvedValue({ invoiceId: "inv-1", accepted: true }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Admin: invoices the portal does not settle", () => {
  it("shows what to look for on the portal and warns about two invoices for one sale", async () => {
    renderIt([invoice()]);
    expect(screen.getByText(/11222333000181 · série 1 · DPS 7/)).toBeTruthy();
    await openDialog();
    expect(screen.getByText(/pode ficar com duas notas/)).toBeTruthy();
  });

  it("needs the confirmation and a reason before anything is sent", async () => {
    renderIt([invoice()]);
    await openDialog();
    confirm();
    expect(await screen.findByText(t.errorChecked)).toBeTruthy();
    expect(screen.getByText(t.errorReason)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    fill("curto");
    confirm();
    fill("Conferi no portal e não achei");
    fireEvent.click(screen.getByRole("checkbox"));
    confirm();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("sends the request once and says the last check is running", async () => {
    renderIt([invoice()]);
    await openDialog();
    fireEvent.click(screen.getByRole("checkbox"));
    fill("  Conferi no portal e não achei  ");
    confirm();
    confirm();
    await screen.findByText(t.requested);
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.close).toHaveBeenCalledWith("t-1", "inv-1", { checkedOnPortal: true, reason: "Conferi no portal e não achei" });
    expect(screen.queryByRole("button", { name: t.close })).toBeNull();
  });

  it("offers no button while the automatic checks still have time", () => {
    renderIt([invoice({ closableAt: "2026-12-10T13:00:00Z" })]);
    expect(screen.queryByRole("button", { name: t.close })).toBeNull();
    expect(screen.getByText(t.waiting)).toBeTruthy();
  });

  it("keeps the dialog open with the error when the request is refused", async () => {
    mocks.close.mockRejectedValue(new ApiError(409, "changed"));
    renderIt([invoice()]);
    await openDialog();
    fireEvent.click(screen.getByRole("checkbox"));
    fill("Conferi no portal e não achei");
    confirm();
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

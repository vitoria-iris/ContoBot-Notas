// @vitest-environment jsdom
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PanelQuotaBanner, PanelQuotaUsage, usePanelQuota } from "@/components/dashboard/panel-quota";
import { panelQuota, type PanelQuota } from "@/lib/api";
import { DeploymentConfigProvider } from "@/lib/deployment-config-context";
import { CLOUD_DEFAULT_CONFIG } from "@/lib/deployment-config";
import pt from "@/messages/pt.json";

const quota = (patch: Partial<PanelQuota> = {}): PanelQuota => ({ access: "plan", planName: "Inicial", limit: 500, authorized: 10, pending: 2, warning: null, canManagePlan: true, ...patch });
const show = (ui: React.ReactNode) => render(<NextIntlClientProvider locale="pt" messages={pt}>{ui}</NextIntlClientProvider>);

describe("panel quota", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the month's use, and no banner while there is room", () => {
    show(<><PanelQuotaBanner quota={quota()} /><PanelQuotaUsage quota={quota()} /></>);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("12 de 500 notas neste mês")).toBeTruthy();
  });

  it.each([
    [{ warning: "near", authorized: 400, pending: 0 }, /usaram 400 das 500/],
    [{ warning: "full" }, /As 500 notas deste mês acabaram/],
    [{ access: "paused", limit: 0 }, /está pausada/],
    [{ access: "no_plan", limit: 0 }, /está sem plano/],
  ] as Array<[Partial<PanelQuota>, RegExp]>)("warns %j", (patch, text) => {
    show(<PanelQuotaBanner quota={quota(patch)} />);
    expect(screen.getByRole("status").textContent).toMatch(text);
  });

  it("offers the plan page only to who can manage it", () => {
    show(<PanelQuotaBanner quota={quota({ warning: "full", canManagePlan: false })} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("asks nothing in the cloud and hides the numbers of the previous workspace", async () => {
    const get = vi.spyOn(panelQuota, "get").mockResolvedValueOnce(quota()).mockReturnValue(new Promise(() => {}));
    renderHook(() => usePanelQuota("a", "/app"), { wrapper: ({ children }) => <DeploymentConfigProvider config={CLOUD_DEFAULT_CONFIG}>{children}</DeploymentConfigProvider> });
    expect(get).not.toHaveBeenCalled();
    const hook = renderHook(({ tenant }) => usePanelQuota(tenant, "/app"), {
      initialProps: { tenant: "a" },
      wrapper: ({ children }) => <DeploymentConfigProvider config={{ ...CLOUD_DEFAULT_CONFIG, deploymentMode: "self_hosted", billingEnabled: false }}>{children}</DeploymentConfigProvider>,
    });
    await waitFor(() => expect(hook.result.current?.limit).toBe(500));
    hook.rerender({ tenant: "b" });
    expect(hook.result.current).toBeNull();
  });
});

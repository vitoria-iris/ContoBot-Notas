// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearFlag, readFlag, writeFlag } from "@/lib/onboarding-flags";

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe("onboarding flags", () => {
  it("remembers a flag per workspace and per flag", () => {
    writeFlag("t1", "noteBannerDismissed");
    expect(readFlag("t1", "noteBannerDismissed")).toBe(true);
    expect(readFlag("t2", "noteBannerDismissed")).toBe(false);
  });

  it("clears a flag once consumed", () => {
    writeFlag("t1", "envHighlightPending");
    clearFlag("t1", "envHighlightPending");
    expect(readFlag("t1", "envHighlightPending")).toBe(false);
  });

  it("does not break when the browser storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(readFlag("t1", "noteBannerDismissed")).toBe(false);
    expect(() => writeFlag("t1", "noteBannerDismissed")).not.toThrow();
  });
});

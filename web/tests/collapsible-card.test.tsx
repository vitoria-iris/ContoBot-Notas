// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollapsibleCard, CollapsibleGroup } from "@/components/ui/collapsible-card";

const scrollIntoView = vi.fn();
const toggle = (name = "Fiscal") => screen.getByRole("button", { name });
const isOpen = (name?: string) => toggle(name).getAttribute("aria-expanded") === "true";
const noNavigation = (event: { preventDefault: () => void }) => event.preventDefault();
const arrive = (hash: string) => window.history.replaceState(null, "", hash);

beforeEach(() => { scrollIntoView.mockReset(); Element.prototype.scrollIntoView = scrollIntoView; arrive("/"); });
afterEach(cleanup);

describe("CollapsibleCard", () => {
  it("starts closed, opens and closes with the button, and links it to the content", () => {
    render(<CollapsibleCard id="fiscal" title="Fiscal" summary="All set"><p>inside</p></CollapsibleCard>);
    expect(isOpen()).toBe(false);
    // A native button is what makes Enter and Space work; the e2e spec presses the real keys.
    expect(toggle().tagName).toBe("BUTTON");
    expect(toggle().className).toContain("min-h-11");
    const content = document.getElementById(toggle().getAttribute("aria-controls")!)!;
    expect(content.hidden).toBe(true);
    fireEvent.click(toggle());
    expect([isOpen(), content.hidden]).toEqual([true, false]);
    fireEvent.click(toggle());
    expect([isOpen(), content.hidden]).toEqual([false, true]);
  });

  it("is a heading named by the title only, with the summary as its description", () => {
    render(<CollapsibleCard id="fiscal" title="Fiscal" summary="All set">x</CollapsibleCard>);
    expect(screen.getByRole("heading", { level: 2, name: "Fiscal" })).toBeTruthy();
    expect(document.getElementById(toggle().getAttribute("aria-describedby")!)!.textContent).toBe("All set");
  });

  it("keeps the other header buttons outside the toggle", () => {
    const action = vi.fn();
    render(<CollapsibleCard id="fiscal" title="Fiscal" summary="s" actions={<button onClick={action}>Upload</button>}>x</CollapsibleCard>);
    expect(toggle().contains(screen.getByRole("button", { name: "Upload" }))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    expect(action).toHaveBeenCalledOnce();
    expect(isOpen()).toBe(false);
  });

  it("keeps what was typed after closing and opening", () => {
    render(<CollapsibleCard id="fiscal" title="Fiscal" summary="s" defaultOpen><input aria-label="Name" /></CollapsibleCard>);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "typed" } });
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("typed");
  });

  it("opens when something becomes pending and does not close by itself when it is solved", () => {
    const card = (pending: boolean) => <CollapsibleCard id="fiscal" title="Fiscal" summary="s" pending={pending}>x</CollapsibleCard>;
    const view = render(card(false));
    expect(isOpen()).toBe(false);
    view.rerender(card(true));
    expect(isOpen()).toBe(true);
    view.rerender(card(false));
    expect(isOpen()).toBe(true);
  });

  it("respects the person's choice, even when the block is mounted again", () => {
    const card = (key: string, pending: boolean) => <CollapsibleGroup><CollapsibleCard key={key} id="fiscal" title="Fiscal" summary="s" pending={pending}>x</CollapsibleCard></CollapsibleGroup>;
    const view = render(card("a", true));
    fireEvent.click(toggle());
    view.rerender(card("a", false));
    view.rerender(card("a", true));
    expect(isOpen()).toBe(false);
    view.rerender(card("b", true));
    expect(isOpen()).toBe(false);
  });

  it("opens and scrolls when the page is reached by its #id, only for that block", () => {
    arrive("#fiscal");
    render(<><CollapsibleCard id="fiscal" title="Fiscal" summary="s">x</CollapsibleCard><CollapsibleCard id="nfe" title="NF-e" summary="s">x</CollapsibleCard></>);
    expect([isOpen("Fiscal"), isOpen("NF-e")]).toEqual([true, false]);
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect((scrollIntoView.mock.instances[0] as unknown as HTMLElement).id).toBe("fiscal");
  });

  it("opens by a link inside the page every time, even when the hash is already there", () => {
    render(<><a href="#fiscal" onClick={noNavigation}>go</a><CollapsibleCard id="fiscal" title="Fiscal" summary="s">x</CollapsibleCard></>);
    fireEvent.click(screen.getByText("go"));
    expect(isOpen()).toBe(true);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByText("go"));
    expect(isOpen()).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("ignores a link to another place or one opened in a new tab", () => {
    render(<><a href="https://example.com/#fiscal" onClick={noNavigation}>other</a><a href="#fiscal" onClick={noNavigation}>go</a><CollapsibleCard id="fiscal" title="Fiscal" summary="s">x</CollapsibleCard></>);
    fireEvent.click(screen.getByText("other"));
    fireEvent.click(screen.getByText("go"), { ctrlKey: true });
    expect(isOpen()).toBe(false);
  });

  it("opens on a hash change, such as the browser's back button", () => {
    render(<CollapsibleCard id="fiscal" title="Fiscal" summary="s">x</CollapsibleCard>);
    arrive("#fiscal");
    act(() => { window.dispatchEvent(new Event("hashchange")); });
    expect(isOpen()).toBe(true);
  });
});

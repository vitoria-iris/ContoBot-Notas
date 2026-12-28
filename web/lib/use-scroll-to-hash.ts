"use client";

import { useEffect, useEffectEvent, useState } from "react";

const HIGHLIGHT = ["ring-2", "ring-accent/70", "transition-shadow", "duration-700"];
const HIGHLIGHT_MS = 2000;
const HOLD_MS = 5000;
const INTERACTIONS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

interface Options {
  /** Runs before the scroll, for example to open a closed block. */
  onMatch?: () => void;
  /** Ignores the hash the page already has: only a new click or a hash change counts. */
  skipFirst?: boolean;
}

/** The hash a plain click on a link of this same page leads to. Next moves with pushState, which fires no `hashchange`. */
function clickedHash(event: MouseEvent): string | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest("a") : null;
  if (!link || (link.target && link.target !== "_self")) return null;
  return link.origin === window.location.origin && link.pathname === window.location.pathname ? link.hash : null;
}

/** The blocks above still load and grow after the scroll: brings the element back each time, until the person touches the page. */
function holdInPlace(element: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined" || !element.parentElement) return () => undefined;
  let first = true; // the observer always reports once at the start
  const observer = new ResizeObserver(() => {
    if (!first) element.scrollIntoView({ block: "start", behavior: "instant" });
    first = false;
  });
  const release = () => {
    observer.disconnect();
    clearTimeout(timer);
    INTERACTIONS.forEach((name) => window.removeEventListener(name, release, true));
  };
  const timer = setTimeout(release, HOLD_MS);
  observer.observe(element.parentElement);
  INTERACTIONS.forEach((name) => window.addEventListener(name, release, { capture: true, passive: true }));
  return release;
}

/**
 * Pages load their data after render, so the browser cannot jump to #id by itself.
 * When the URL hash matches `id` (on arrival or by a link of the page), scrolls to the element and gives it a ring that fades after ~2s.
 */
export function useScrollToHash(id: string, ready = true, { onMatch, skipFirst = false }: Options = {}): void {
  const [arrivals, setArrivals] = useState(0);
  const arrive = useEffectEvent((hash: string | null) => {
    if (hash !== `#${id}`) return;
    onMatch?.();
    setArrivals((value) => value + 1);
  });

  useEffect(() => {
    if (!ready) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the hash is outside React and is only known in the browser
    if (!skipFirst) arrive(window.location.hash);
    const onHashChange = () => arrive(window.location.hash);
    const onClick = (event: MouseEvent) => arrive(clickedHash(event));
    window.addEventListener("hashchange", onHashChange);
    document.addEventListener("click", onClick);
    return () => { window.removeEventListener("hashchange", onHashChange); document.removeEventListener("click", onClick); };
  }, [id, ready, skipFirst]);

  // Apart from the match, so it runs after `onMatch` is on the screen.
  useEffect(() => {
    const element = arrivals > 0 ? document.getElementById(id) : null;
    if (!element) return;
    element.scrollIntoView({ block: "start" });
    const release = holdInPlace(element);
    element.classList.add(...HIGHLIGHT);
    const timer = setTimeout(() => element.classList.remove(...HIGHLIGHT), HIGHLIGHT_MS);
    return () => { release(); clearTimeout(timer); element.classList.remove(...HIGHLIGHT); };
  }, [id, arrivals]);
}

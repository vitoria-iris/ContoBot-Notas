/** Arrives by the link of a collapsible block (`#id`), so it is open when it shows up. */
export function openBlock(id: string): void {
  Element.prototype.scrollIntoView = () => undefined; // jsdom has none
  window.history.replaceState(null, "", `#${id}`); // no late `hashchange`, unlike location.hash
}

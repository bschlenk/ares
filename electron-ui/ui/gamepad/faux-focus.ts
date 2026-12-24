import { nearestInDirection, type Box, type Direction } from './spatial.js';

let sequence = 0;
export const uniqueId = (prefix: string) => `${prefix}-${++sequence}`;

/**
 * Popups must live inside the topmost modal dialog: everything outside it is inert.
 * As a manual popover the element also enters the top layer above that dialog.
 */
export function popupHost(target: Element): HTMLElement {
  return target.closest('dialog') ?? document.body;
}

/** Point an owner that keeps DOM focus at a popup item; restores prior attributes on release. */
export class ActiveDescendant {
  #previous: { active: string | null; controls: string | null };
  constructor(readonly owner: HTMLElement, popup: HTMLElement) {
    this.#previous = { active: owner.getAttribute('aria-activedescendant'), controls: owner.getAttribute('aria-controls') };
    owner.setAttribute('aria-controls', popup.id);
  }
  set(item: HTMLElement): void { this.owner.setAttribute('aria-activedescendant', item.id); }
  release(): void {
    const restore = (name: string, value: string | null) => value === null ? this.owner.removeAttribute(name) : this.owner.setAttribute(name, value);
    restore('aria-activedescendant', this.#previous.active);
    restore('aria-controls', this.#previous.controls);
  }
}

const box = (element: Element): Box => element.getBoundingClientRect();

/** Move among popup items by screen position, wrapping around the far edge. */
export function moveWithin(items: readonly HTMLElement[], current: HTMLElement, direction: Direction): HTMLElement {
  const others = items.filter(item => item !== current);
  const from = box(current);
  const index = nearestInDirection(from, others.map(box), direction);
  if (index >= 0) return others[index]!;
  // Wrap: aim from just beyond the opposite edge of the whole popup.
  const bounds = items.map(box).reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) }));
  const width = from.right - from.left, height = from.bottom - from.top;
  const origin: Box = direction === 'down' ? { ...from, top: bounds.top - height - 2, bottom: bounds.top - 2 }
    : direction === 'up' ? { ...from, top: bounds.bottom + 2, bottom: bounds.bottom + height + 2 }
    : direction === 'right' ? { ...from, left: bounds.left - width - 2, right: bounds.left - 2 }
    : { ...from, left: bounds.right + 2, right: bounds.right + width + 2 };
  const wrapped = nearestInDirection(origin, items.map(box), direction);
  return wrapped >= 0 ? items[wrapped]! : current;
}

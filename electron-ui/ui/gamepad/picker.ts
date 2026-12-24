import type { PadPress } from './reader.js';
import { ActiveDescendant, popupHost, uniqueId } from './faux-focus.js';

/**
 * A gamepad replacement for a <select>'s native popup, which synthetic input cannot
 * drive. Focus stays on the select; the highlighted option is its active descendant.
 */
export class SelectPicker {
  #select?: HTMLSelectElement;
  #element?: HTMLElement;
  #focus?: ActiveDescendant;
  #items: HTMLElement[] = [];
  #index = 0;
  #onBlur = () => this.close();

  get target(): HTMLSelectElement | undefined { return this.#select; }

  open(select: HTMLSelectElement): void {
    this.close();
    const enabled = [...select.options].filter(option => !option.disabled && !option.hidden);
    if (!enabled.length) return;
    this.#select = select;
    const element = this.#element = document.createElement('div');
    element.className = 'gamepad-picker';
    element.id = uniqueId('gamepad-picker');
    element.setAttribute('popover', 'manual');
    element.setAttribute('role', 'listbox');
    const label = select.labels?.[0]?.textContent?.trim() || select.getAttribute('aria-label');
    if (label) element.setAttribute('aria-label', label);
    element.addEventListener('pointerdown', event => event.preventDefault());
    element.addEventListener('mousedown', event => event.preventDefault());
    element.addEventListener('click', event => {
      const item = (event.target as Element).closest<HTMLElement>('[role="option"]');
      if (item) { this.#highlight(this.#items.indexOf(item)); this.#choose(); }
    });
    this.#items = enabled.map(option => {
      const item = document.createElement('div');
      item.setAttribute('role', 'option'); item.id = uniqueId('gamepad-option');
      item.textContent = option.label || option.text;
      item.dataset.value = option.value;
      item.setAttribute('aria-selected', String(option.selected));
      return item;
    });
    element.append(...this.#items);
    this.#focus = new ActiveDescendant(select, element);
    popupHost(select).append(element);
    element.showPopover();
    this.#place();
    this.#highlight(Math.max(0, enabled.findIndex(option => option.selected)));
    select.addEventListener('blur', this.#onBlur);
  }

  close(): void {
    this.#select?.removeEventListener('blur', this.#onBlur);
    this.#focus?.release();
    this.#element?.remove();
    this.#select = this.#element = this.#focus = undefined;
    this.#items = [];
  }

  handle(press: PadPress): boolean {
    if (!this.#select) return false;
    const page = Math.max(1, Math.floor((this.#element!.clientHeight || 1) / (this.#items[0]?.offsetHeight || 1)) - 1);
    switch (press.button) {
      case 'up': this.#highlight(Math.max(0, this.#index - 1)); break;
      case 'down': this.#highlight(Math.min(this.#items.length - 1, this.#index + 1)); break;
      case 'lb': case 'left': this.#highlight(Math.max(0, this.#index - page)); break;
      case 'rb': case 'right': this.#highlight(Math.min(this.#items.length - 1, this.#index + page)); break;
      case 'a': if (!press.repeat) this.#choose(); break;
      case 'b': this.close(); break;
    }
    return true;
  }

  #place(): void {
    const element = this.#element!, anchor = this.#select!.getBoundingClientRect();
    const below = innerHeight - anchor.bottom - 8, above = anchor.top - 8;
    const downward = below >= Math.min(240, above);
    element.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - element.offsetWidth - 8))}px`;
    element.style.minWidth = `${anchor.width}px`;
    element.style.maxHeight = `${Math.max(120, downward ? below : above)}px`;
    if (downward) element.style.top = `${anchor.bottom + 4}px`;
    else element.style.bottom = `${innerHeight - anchor.top + 4}px`;
  }

  #highlight(index: number): void {
    this.#items[this.#index]?.classList.remove('active');
    this.#index = index;
    const item = this.#items[index]!;
    item.classList.add('active');
    item.scrollIntoView({ block: 'nearest' });
    this.#focus?.set(item);
  }

  #choose(): void {
    const select = this.#select!, value = this.#items[this.#index]!.dataset.value!;
    this.close();
    if (select.value === value) return;
    select.value = value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

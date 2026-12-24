import type { PadPress } from './reader.js';
import { ActiveDescendant, moveWithin, popupHost, uniqueId } from './faux-focus.js';

type Action = 'shift' | 'symbols' | 'letters' | 'backspace' | 'space' | 'done' | 'left' | 'right';
interface Key { label: string; text?: string; action?: Action; name?: string; span?: number }

const chars = (row: string): Key[] => [...row].map(text => ({ label: text, text }));
const special = (label: string, action: Action, name: string, span = 1): Key => ({ label, action, name, span });
const letters: Key[][] = [
  chars('1234567890'),
  chars('qwertyuiop'),
  chars('asdfghjkl-'),
  [special('⇧', 'shift', 'Shift'), ...chars('zxcvbnm,.')],
  [special('&123', 'symbols', 'Symbols', 2), { label: '@', text: '@' }, special('Space', 'space', 'Space', 4), special('⌫', 'backspace', 'Backspace'), special('Done', 'done', 'Done', 2)],
];
const symbols: Key[][] = [
  chars('1234567890'),
  chars('!@#$%^&*()'),
  chars('_=+[]{}\\|/'),
  chars(';:\'"<>?`~,'),
  [special('ABC', 'letters', 'Letters', 2), { label: '.', text: '.' }, special('Space', 'space', 'Space', 4), special('⌫', 'backspace', 'Backspace'), special('Done', 'done', 'Done', 2)],
];
const numeric: Key[][] = [
  chars('123'), chars('456'), chars('789'),
  [{ label: '-', text: '-' }, { label: '0', text: '0' }, { label: '.', text: '.' }],
  [special('⌫', 'backspace', 'Backspace'), special('Done', 'done', 'Done', 2)],
];

const textTypes = new Set(['text', 'search', 'url', 'email', 'password', 'tel', 'number']);
/** Elements that accept typed text and therefore get the on-screen keyboard. */
export function acceptsText(element: Element | null): boolean {
  if (element instanceof HTMLInputElement) return textTypes.has(element.type) && !element.readOnly && !element.disabled;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly && !element.disabled;
  return element instanceof HTMLElement && element.isContentEditable;
}

/**
 * A gamepad-driven keyboard. DOM focus never leaves the text field, so the page's own
 * input, keydown and blur handling keep working; the highlighted key is exposed through
 * aria-activedescendant on the field.
 */
export class OnScreenKeyboard {
  #target?: HTMLElement;
  #element?: HTMLElement;
  #focus?: ActiveDescendant;
  #active?: HTMLElement;
  #layout: Key[][] = letters;
  #shift = false;
  #caps = false;
  #onBlur = () => this.close();

  get target(): HTMLElement | undefined { return this.#target; }

  open(target: HTMLElement): void {
    if (this.#target === target) return;
    this.close();
    this.#target = target;
    const element = this.#element = document.createElement('div');
    element.className = 'gamepad-keyboard';
    element.id = uniqueId('gamepad-keyboard');
    element.setAttribute('popover', 'manual');
    element.setAttribute('role', 'grid');
    element.setAttribute('aria-label', 'On-screen keyboard');
    // Keep focus (and the caret) in the field when keys are clicked with a pointer.
    element.addEventListener('pointerdown', event => event.preventDefault());
    element.addEventListener('mousedown', event => event.preventDefault());
    element.addEventListener('click', event => {
      const key = (event.target as Element).closest<HTMLElement>('[role="gridcell"]');
      if (key) { this.#highlight(key); this.#press(); }
    });
    this.#focus = new ActiveDescendant(target, element);
    this.#layout = target instanceof HTMLInputElement && target.type === 'number' ? numeric : letters;
    this.#shift = this.#caps = false;
    popupHost(target).append(element);
    element.showPopover();
    this.#render(0, 0);
    target.addEventListener('blur', this.#onBlur);
    // Keep the field visible above the keyboard.
    const keyboardTop = element.getBoundingClientRect().top;
    if (target.getBoundingClientRect().bottom > keyboardTop) target.scrollIntoView({ block: 'center' });
  }

  close(): void {
    this.#target?.removeEventListener('blur', this.#onBlur);
    this.#focus?.release();
    this.#element?.remove();
    this.#target = this.#element = this.#focus = this.#active = undefined;
  }

  /** Handle a gamepad press while open; every press is consumed. */
  handle(press: PadPress): boolean {
    if (!this.#target || !this.#active) return false;
    switch (press.button) {
      case 'up': case 'down': case 'left': case 'right':
        this.#highlight(moveWithin(this.#keys(), this.#active, press.button)); break;
      case 'a': if (!press.repeat) this.#press(); break;
      case 'b': this.close(); break;
      case 'x': this.#delete(); break;
      case 'y': this.#insert(' '); break;
      case 'lb': this.#caret(-1); break;
      case 'rb': this.#caret(1); break;
      case 'lt': this.#caps = !this.#caps; this.#shift = false; this.#refresh(); break;
      case 'start': this.#done(); break;
    }
    return true;
  }

  #keys(): HTMLElement[] { return [...this.#element!.querySelectorAll<HTMLElement>('[role="gridcell"]')]; }

  #render(row: number, column: number): void {
    const element = this.#element!;
    element.replaceChildren();
    const upper = this.#shift || this.#caps;
    this.#layout.forEach((keys, r) => {
      const rowElement = document.createElement('div');
      rowElement.setAttribute('role', 'row');
      keys.forEach((key, c) => {
        const cell = document.createElement('div');
        cell.setAttribute('role', 'gridcell');
        cell.id = uniqueId('gamepad-key');
        cell.dataset.row = String(r); cell.dataset.column = String(c);
        cell.style.flexGrow = String(key.span ?? 1);
        const text = key.text && upper ? key.text.toUpperCase() : key.text;
        cell.textContent = text ?? key.label;
        if (key.name) cell.setAttribute('aria-label', key.name);
        if (key.action === 'shift') cell.setAttribute('aria-pressed', String(upper));
        rowElement.append(cell);
      });
      element.append(rowElement);
    });
    const hints = document.createElement('div');
    hints.className = 'gamepad-hints'; hints.setAttribute('aria-hidden', 'true');
    hints.textContent = 'Ⓐ type · Ⓑ close · Ⓧ delete · Ⓨ space · LB/RB move cursor · LT caps · ☰ done';
    element.append(hints);
    const rows = element.querySelectorAll('[role="row"]');
    const targetRow = rows[Math.min(row, rows.length - 1)]!;
    this.#highlight(targetRow.children[Math.min(column, targetRow.children.length - 1)] as HTMLElement);
  }

  #refresh(): void {
    const row = Number(this.#active?.dataset.row ?? 0), column = Number(this.#active?.dataset.column ?? 0);
    this.#render(row, column);
  }

  #highlight(key: HTMLElement): void {
    this.#active?.removeAttribute('aria-selected');
    this.#active = key;
    key.setAttribute('aria-selected', 'true');
    this.#focus?.set(key);
  }

  #press(): void {
    const key = this.#layout[Number(this.#active!.dataset.row)]![Number(this.#active!.dataset.column)]!;
    if (key.text) {
      this.#insert(this.#shift || this.#caps ? key.text.toUpperCase() : key.text);
      if (this.#shift) { this.#shift = false; this.#refresh(); }
      return;
    }
    switch (key.action) {
      case 'shift': this.#shift = !this.#shift; this.#refresh(); break;
      case 'symbols': this.#layout = symbols; this.#render(0, 0); break;
      case 'letters': this.#layout = letters; this.#render(0, 0); break;
      case 'space': this.#insert(' '); break;
      case 'backspace': this.#delete(); break;
      case 'done': this.#done(); break;
    }
  }

  #insert(text: string): void {
    const target = this.#target!;
    if (document.activeElement !== target) target.focus({ preventScroll: true });
    // insertText keeps undo history and fires the same input events as typing.
    if (document.execCommand('insertText', false, text)) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      target.value += text;
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }

  #delete(): void {
    const target = this.#target!;
    if (document.activeElement !== target) target.focus({ preventScroll: true });
    if (document.execCommand('delete')) return;
    if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value) {
      target.value = target.value.slice(0, -1);
      target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }
  }

  #caret(delta: number): void {
    const target = this.#target!;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      try {
        const position = Math.max(0, Math.min(target.value.length, (delta < 0 ? target.selectionStart ?? 0 : target.selectionEnd ?? 0) + delta));
        target.setSelectionRange(position, position);
      } catch { /* Number and email inputs expose no selection. */ }
    } else getSelection()?.modify('move', delta < 0 ? 'backward' : 'forward', 'character');
  }

  /** Finish entry: deliver Enter like a physical keyboard would, then dismiss. */
  #done(): void {
    const target = this.#target!;
    this.close();
    if (target instanceof HTMLTextAreaElement || target.isContentEditable) return;
    const init = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true };
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    if (proceed && target instanceof HTMLInputElement) target.form?.requestSubmit();
  }
}

import type { GamepadInput } from '../../settings/input.js';
import { OnScreenKeyboard, acceptsText } from './keyboard.js';
import { SelectPicker } from './picker.js';
import { PadReader, type PadPress } from './reader.js';
import { nearestInDirection, type Direction } from './spatial.js';
import { tabbable } from './tabbable.js';

export interface NavigationSettings { menuButton: number; horizontal: 'spatial' | 'tab-order'; deadzone: number }
export interface GamepadNavigationOptions {
  settings(): NavigationSettings;
  /** The dedicated menu button (Xbox/PS/Home): open, cycle and dismiss app menus. */
  cycleMenu(): void;
  gamepads?(): readonly (GamepadInput | null)[];
}
export interface GamepadNavigation {
  /** Standard button indices the interface consumed and that remain held; games must ignore them. */
  owned(): ReadonlySet<number>;
  /** Process one frame of gamepad state. Installed callers get this on every animation frame. */
  frame(now: number): void;
  /** Handle a menu/Home button press delivered outside Chromium's Gamepad API (e.g. SDL3 helper). */
  triggerMenu(now?: number): void;
  readonly keyboard: OnScreenKeyboard;
  readonly picker: SelectPicker;
}

const arrowKeys: Record<Direction, string> = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const SCROLL_SPEED = 18;
const MENU_DEDUP_MS = 250;

/** The topmost modal dialog; everything outside it is inert, so it bounds navigation. */
export function modalScope(): HTMLDialogElement | undefined {
  const focused = document.activeElement?.closest('dialog');
  if (focused?.matches(':modal')) return focused;
  return [...document.querySelectorAll('dialog')].filter(dialog => dialog.matches(':modal')).at(-1);
}

/** A plugin can temporarily take raw gamepad input (for example to record a binding). */
function captured(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[data-gamepad-capture]')].some(element => element.checkVisibility());
}

function dispatchKey(target: Element, key: string): boolean {
  const init = { key, code: key, bubbles: true, cancelable: true, composed: true };
  const down = new KeyboardEvent('keydown', init);
  target.dispatchEvent(down);
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  return down.defaultPrevented;
}

function focus(element: HTMLElement): void {
  element.focus({ preventScroll: true, focusVisible: true } as FocusOptions);
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function candidates(scope: HTMLElement, current: Element): HTMLElement[] {
  const list = tabbable(scope).filter((element): element is HTMLElement => element instanceof HTMLElement && !element.closest('.gamepad-keyboard,.gamepad-picker'));
  // Tab order only reaches the checked radio; arrow movement reaches the whole group.
  if (current instanceof HTMLInputElement && current.type === 'radio' && current.name) {
    for (const radio of (current.form ?? scope).querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(current.name)}"]`)) {
      if (!list.includes(radio) && !radio.disabled && radio.checkVisibility() && scope.contains(radio)) list.push(radio);
    }
  }
  return list;
}

/** Arrow keys belong to a composite widget unless its orientation says otherwise. */
function delegates(current: Element, direction: Direction): boolean {
  if (acceptsText(current) || current instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range'].includes(current.type)) return false;
  const orientation = current.closest('[aria-orientation]')?.getAttribute('aria-orientation');
  const vertical = direction === 'up' || direction === 'down';
  return !(orientation === 'vertical' && !vertical || orientation === 'horizontal' && vertical);
}

function scrollParent(element: Element, vertical: boolean): Element | undefined {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node), overflow = vertical ? style.overflowY : style.overflowX;
    const room = vertical ? node.scrollHeight > node.clientHeight : node.scrollWidth > node.clientWidth;
    if (room && /auto|scroll/.test(overflow)) return node;
  }
  return undefined;
}

function navigate(current: HTMLElement, direction: Direction, scope: HTMLElement, horizontal: NavigationSettings['horizontal']): void {
  const vertical = direction === 'up' || direction === 'down';
  if (current instanceof HTMLInputElement && current.type === 'range' && !vertical) {
    if (direction === 'right') current.stepUp(); else current.stepDown();
    current.dispatchEvent(new Event('input', { bubbles: true }));
    current.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  if (delegates(current, direction) && dispatchKey(current, arrowKeys[direction])) return;
  const list = candidates(scope, current);
  if (!vertical && horizontal === 'tab-order') {
    const index = list.indexOf(current);
    const next = list[(index + (direction === 'right' ? 1 : -1) + list.length) % list.length];
    if (next) focus(next);
    return;
  }
  const others = list.filter(element => element !== current);
  const index = nearestInDirection(current.getBoundingClientRect(), others.map(element => element.getBoundingClientRect()), direction);
  if (index >= 0) { focus(others[index]!); return; }
  // Nothing further that way: reveal more of a long scrolling page instead.
  const container = scrollParent(current, vertical);
  if (container) {
    const sign = direction === 'down' || direction === 'right' ? 1 : -1;
    container.scrollBy({ [vertical ? 'top' : 'left']: sign * (vertical ? container.clientHeight : container.clientWidth) * 0.8, behavior: 'smooth' });
  }
}

function switchTab(current: HTMLElement, scope: HTMLElement, delta: number): void {
  const list = current.closest('[role="tablist"]') ?? scope.querySelector('[role="tablist"]');
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')].filter(tab => tab.checkVisibility() && tab.getAttribute('aria-disabled') !== 'true' && !(tab as HTMLButtonElement).disabled);
  if (!tabs.length) return;
  const index = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true');
  const next = tabs[(index + delta + tabs.length) % tabs.length]!;
  next.click();
  focus(next);
}

export function createGamepadNavigation(options: GamepadNavigationOptions): GamepadNavigation {
  const reader = new PadReader(), keyboard = new OnScreenKeyboard(), picker = new SelectPicker();
  const owned = new Set<number>();
  const root = document.documentElement;
  let lastMenuAt = -Infinity;
  const leaveGamepadMode = (event: Event) => { if (event.isTrusted) delete root.dataset.inputModality; };
  window.addEventListener('keydown', leaveGamepadMode, true);
  window.addEventListener('pointerdown', leaveGamepadMode, true);

  function triggerMenu(now = performance.now()): void {
    if (!document.hasFocus() || captured()) return;
    if (now - lastMenuAt < MENU_DEDUP_MS) return;
    lastMenuAt = now;
    keyboard.close();
    picker.close();
    options.cycleMenu();
    root.dataset.inputModality = 'gamepad';
  }

  function interfacePress(press: PadPress, scope: HTMLDialogElement): void {
    for (const popup of [picker, keyboard]) {
      if (popup.target && (document.activeElement !== popup.target || !scope.contains(popup.target))) popup.close();
      if (popup.handle(press)) return;
    }
    let current = document.activeElement;
    if (!(current instanceof HTMLElement) || !scope.contains(current) || current === scope) {
      // Start from the dialog's first control rather than acting on nothing.
      const first = tabbable(scope)[0];
      if (first instanceof HTMLElement && press.button !== 'b') { focus(first); return; }
      current = scope;
    }
    const element = current as HTMLElement;
    switch (press.button) {
      case 'up': case 'down': case 'left': case 'right':
        navigate(element, press.button, scope, options.settings().horizontal); break;
      case 'a':
        if (press.repeat) break;
        if (acceptsText(element)) keyboard.open(element);
        else if (element instanceof HTMLSelectElement) picker.open(element);
        else if (!dispatchKey(element, 'Enter')) element.click();
        break;
      case 'b':
        if (!dispatchKey(element, 'Escape')) scope.requestClose();
        break;
      case 'lb': switchTab(element, scope, -1); break;
      case 'rb': switchTab(element, scope, 1); break;
    }
  }

  function frame(now: number): void {
    const settings = options.settings();
    const { presses, scroll } = reader.read(options.gamepads?.() ?? navigator.getGamepads(), now, settings.menuButton, settings.deadzone);
    for (const index of owned) if (!reader.rawHeld.has(index)) owned.delete(index);
    if (!document.hasFocus() || captured()) return;
    const scope = modalScope();
    let consumed = false;
    for (const press of presses) {
      if (press.button === 'menu') {
        if (!press.repeat) triggerMenu(now);
        consumed = true;
      } else if (scope) {
        interfacePress(press, scope);
        consumed = true;
      }
    }
    if (consumed || scope) for (const index of reader.rawHeld) owned.add(index);
    if (consumed) root.dataset.inputModality = 'gamepad';
    if (scope && (scroll.x || scroll.y) && !keyboard.target && !picker.target) {
      const target = document.activeElement && scope.contains(document.activeElement) ? document.activeElement : scope;
      const container = scrollParent(target, Math.abs(scroll.y) >= Math.abs(scroll.x)) ?? scope;
      container.scrollBy(scroll.x * SCROLL_SPEED, scroll.y * SCROLL_SPEED);
    }
  }

  return { owned: () => owned, frame, triggerMenu, keyboard, picker };
}

/** Run gamepad navigation on every animation frame for the life of the page. */
export function installGamepadNavigation(options: GamepadNavigationOptions): GamepadNavigation {
  const navigation = createGamepadNavigation(options);
  const loop = (now: number) => { navigation.frame(now); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  return navigation;
}

/** Hide interface-owned buttons from game input until they are released. */
export function withoutOwnedButtons(gamepads: readonly (GamepadInput | null)[], owned: ReadonlySet<number>): (GamepadInput | null)[] {
  if (!owned.size) return [...gamepads];
  return gamepads.map(pad => pad && { mapping: pad.mapping, connected: pad.connected, axes: pad.axes,
    buttons: pad.buttons.map((button, index) => owned.has(index) ? { pressed: false } : button) });
}

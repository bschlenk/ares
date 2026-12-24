import type { GamepadInput } from '../../settings/input.js';

/** Logical buttons of the W3C standard gamepad layout used for UI navigation. */
export type PadButton = 'up' | 'down' | 'left' | 'right' | 'a' | 'b' | 'x' | 'y'
  | 'lb' | 'rb' | 'lt' | 'rt' | 'select' | 'start' | 'ls' | 'rs' | 'menu';
export interface PadPress { button: PadButton; repeat: boolean }
export interface PadFrame { presses: PadPress[]; scroll: { x: number; y: number } }

const standard: readonly PadButton[] = ['a', 'b', 'x', 'y', 'lb', 'rb', 'lt', 'rt', 'select', 'start', 'ls', 'rs', 'up', 'down', 'left', 'right', 'menu'];
const directions = new Set<PadButton>(['up', 'down', 'left', 'right']);
export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 90;
const STICK_THRESHOLD = 0.5;
const SCROLL_DEADZONE = 0.2;

/**
 * Merges every connected standard-mapped pad into one logical controller and turns
 * held buttons into presses, with keyboard-like auto-repeat for directions.
 */
export class PadReader {
  #held = new Map<PadButton, { since: number; next: number }>();
  /** Standard button indices that were held during the last read, for game-input suppression. */
  rawHeld = new Set<number>();

  read(gamepads: readonly (GamepadInput | null)[], now: number, menuButton = 16, deadzone = 0.12): PadFrame {
    const down = new Set<PadButton>();
    let scrollX = 0, scrollY = 0;
    this.rawHeld.clear();
    for (const pad of gamepads) {
      if (!pad || pad.mapping !== 'standard' || pad.connected === false) continue;
      pad.buttons.forEach((button, index) => {
        if (!button.pressed) return;
        this.rawHeld.add(index);
        if (index === menuButton) down.add('menu');
        else if (index < 16) down.add(standard[index]!);
      });
      const [lx = 0, ly = 0, rx = 0, ry = 0] = pad.axes;
      // The left stick acts as a d-pad on its dominant axis.
      if (Math.max(Math.abs(lx), Math.abs(ly)) > Math.max(STICK_THRESHOLD, deadzone)) {
        if (Math.abs(lx) > Math.abs(ly)) down.add(lx > 0 ? 'right' : 'left');
        else down.add(ly > 0 ? 'down' : 'up');
      }
      if (Math.abs(rx) > Math.max(SCROLL_DEADZONE, deadzone)) scrollX += rx;
      if (Math.abs(ry) > Math.max(SCROLL_DEADZONE, deadzone)) scrollY += ry;
    }
    const presses: PadPress[] = [];
    for (const button of [...this.#held.keys()]) if (!down.has(button)) this.#held.delete(button);
    for (const button of down) {
      const held = this.#held.get(button);
      if (!held) {
        this.#held.set(button, { since: now, next: now + REPEAT_DELAY_MS });
        presses.push({ button, repeat: false });
      } else if (directions.has(button) && now >= held.next) {
        held.next = now + REPEAT_INTERVAL_MS;
        presses.push({ button, repeat: true });
      }
    }
    return { presses, scroll: { x: scrollX, y: scrollY } };
  }

  isHeld(button: PadButton): boolean { return this.#held.has(button); }
  reset(): void { this.#held.clear(); }
}

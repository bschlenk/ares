import { closeModalPanel, isModalPanelOpen, openModalPanel } from '../../plugins/modals.js';
import { closeSettings, showSettings } from '../../workspace/shell.js';

interface Menu { open(): boolean; close(): void; isOpen(): boolean }
const settingsDialog = () => document.getElementById('settings-dialog') as HTMLDialogElement;
const modalPanel = (key: string, size?: { width: number; height: number }): Menu => ({
  open: () => openModalPanel(key, false, size),
  close: () => { closeModalPanel(key); },
  isOpen: () => isModalPanelOpen(key),
});
/** App menus reachable from the gamepad menu button, in cycle order. */
const menus: Menu[] = [
  modalPanel('plugin:ares.library:browser', { width: 920, height: 620 }),
  { open: () => { showSettings(); return true; }, close: closeSettings, isOpen: () => settingsDialog().open },
];

/** Open the first menu; from an open menu advance to the next; after the last, return to the game. */
export function cycleMenu(): void {
  const current = menus.findIndex(menu => menu.isOpen());
  if (current < 0) {
    // Another dialog (save states, a plugin modal) is open: the menu button dismisses it.
    const other = [...document.querySelectorAll('dialog')].filter(dialog => dialog.matches(':modal')).at(-1);
    if (other) { other.requestClose(); return; }
  } else menus[current]!.close();
  for (let index = current + 1; index < menus.length; ++index) if (menus[index]!.open()) return;
}

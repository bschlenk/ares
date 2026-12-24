import {app, BrowserWindow, ipcMain} from 'electron';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const temporary = fs.mkdtempSync('/tmp/ares-gamepad-ui-');
app.setPath('userData', temporary);
Object.assign(process.env, {ARES_PROFILE_DIR: temporary, ARES_ROM: '', ARES_AUTOTEST: '', ARES_SILENT: '1', ARES_BACKGROUND_TEST: '1', ARES_DISABLE_PLUGINS: '1'});
process.argv.push('--no-services');
const commands = [];
ipcMain.on('command', (_event, command) => commands.push(command));
await import('../dist/main.js');
const until = async (check, label = 'condition') => {
  for (let i = 0; i < 300; ++i) { try { const result = await check(); if (result) return result; } catch {} await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Gamepad UI timed out waiting for ${label}`);
};
const deadline = setTimeout(() => app.exit(1), 30000);
app.on('will-quit', () => { clearTimeout(deadline); fs.rmSync(temporary, {recursive: true, force: true}); });
app.whenReady().then(async () => {
  try {
    const window = await until(() => BrowserWindow.getAllWindows()[0], 'window');
    const js = code => window.webContents.executeJavaScript(code);
    await until(() => js("typeof window.stats === 'function'"), 'renderer');
    await until(() => js("document.querySelector('#settings-dialog').open"), 'first-run settings');
    // With plugins disabled, every plugin-manager render reselects the Plugins tab; let it settle first.
    await until(() => js("!document.querySelector('#plugin-management [data-recovery]').hidden"), 'plugin recovery notice');
    await new Promise(resolve => setTimeout(resolve, 500));
    // A fake standard gamepad, read by both game input and interface navigation.
    await js(`Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>true});
      window.fakePad={index:0,id:'fake',mapping:'standard',connected:true,axes:[0,0,0,0],buttons:Array.from({length:17},()=>({pressed:false,value:0}))};
      Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[window.fakePad]});
      document.querySelector('#close-settings').click();`);
    const frames = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    const hold = async (...buttons) => { await js(`window.fakePad.buttons.forEach((b,i)=>{b.pressed=${JSON.stringify(buttons)}.includes(i)})`); await frames(); };
    const press = async button => { await hold(button); await hold(); };
    const active = () => js(`(() => { const a = document.activeElement; return a?.dataset.tab || a?.id || a?.tagName; })()`);
    const A = 0, B = 1, X = 2, RB = 5, UP = 12, DOWN = 13, LEFT = 14, RIGHT = 15, MENU = 16;

    // The menu button opens settings when no library plugin is present, and closes it after the last menu.
    await press(MENU);
    assert.equal(await js("document.querySelector('#settings-dialog').open"), true, 'menu button opens settings');
    assert.equal(await active(), 'general');
    // The vertical tablist owns up/down through its own arrow-key handling.
    await press(DOWN);
    assert.equal(await active(), 'input');
    assert.equal(await js("document.querySelector('[data-page=input]').hidden"), false);
    // Left/right leave a vertical tablist spatially, into the visible page.
    await press(RIGHT);
    assert.equal(await js("document.querySelector('[data-page=input]').contains(document.activeElement)"), true, 'right moves into the tab panel');
    await press(LEFT);
    assert.equal(await active(), 'input', 'left returns to the tab beside it');
    assert.equal(await js("document.documentElement.dataset.inputModality"), 'gamepad');
    await press(RB);
    assert.equal(await active(), 'firmware', 'bumpers switch tabs');
    await press(UP); await press(UP);
    assert.equal(await active(), 'general');

    // A on a select opens a gamepad picker that keeps focus on the select.
    await js("document.querySelector('#system').focus()");
    const before = await js("document.querySelector('#system').value");
    await press(A);
    assert.equal(await js("document.querySelector('.gamepad-picker[role=listbox]')?.matches(':popover-open')"), true);
    assert.equal(await active(), 'system');
    assert.match(await js("document.querySelector('#system').getAttribute('aria-activedescendant')"), /^gamepad-option-/);
    await js("window.changes=0;document.querySelector('#system').addEventListener('change',()=>window.changes++)");
    await press(DOWN); await press(A);
    assert.equal(await js("document.querySelector('.gamepad-picker')"), null, 'choosing closes the picker');
    assert.notEqual(await js("document.querySelector('#system').value"), before);
    assert.equal(await js('window.changes'), 1);
    assert.equal(await js("document.querySelector('#system').hasAttribute('aria-activedescendant')"), false);

    // A on a text field opens the on-screen keyboard; focus never leaves the field.
    await js(`(() => { const input = document.createElement('input'); input.id = 'gamepad-text'; input.type = 'text';
      window.inputs = 0; input.addEventListener('input', () => window.inputs++);
      document.querySelector('[data-page=general]').prepend(input); input.focus(); })()`);
    await press(A);
    assert.equal(await js("document.querySelector('.gamepad-keyboard[role=grid]')?.matches(':popover-open')"), true);
    const highlighted = () => js("document.getElementById(document.activeElement.getAttribute('aria-activedescendant'))?.textContent");
    assert.equal(await active(), 'gamepad-text');
    assert.equal(await highlighted(), '1');
    await press(A); await press(RIGHT); await press(A); await press(DOWN); await press(A);
    assert.equal(await js("document.querySelector('#gamepad-text').value"), '12w');
    assert.equal(await js('window.inputs'), 3, 'typing fires input events');
    await press(X);
    assert.equal(await js("document.querySelector('#gamepad-text').value"), '12');
    await press(B);
    assert.equal(await js("document.querySelector('.gamepad-keyboard')"), null, 'B closes only the keyboard');
    assert.equal(await active(), 'gamepad-text');
    assert.equal(await js("document.querySelector('#gamepad-text').hasAttribute('aria-activedescendant')"), false);
    assert.equal(await js("document.querySelector('#settings-dialog').open"), true);
    await js("document.querySelector('#gamepad-text').remove();document.querySelector('[data-tab=general]').focus()");

    // B closes the dialog; while held it must not reach the game, then it plays normally.
    commands.length = 0;
    await hold(B);
    assert.equal(await js("document.querySelector('#settings-dialog').open"), false, 'B closes settings');
    await frames(); await frames();
    assert.equal(commands.some(c => c.type === 'input' && c.mask & (1 << 5)), false, 'the closing press does not reach the game');
    await hold();
    await hold(B);
    await until(() => commands.some(c => c.type === 'input' && c.mask & (1 << 5)), 'a fresh press reaching the game');
    await hold();
    // A game-bound button never navigates when no menu is open.
    assert.equal(await js("document.querySelector('#settings-dialog').open"), false);

    // The native SDL3 helper delivers Guide/Home through IPC and deduplicates against Chromium button 16.
    await new Promise(resolve => setTimeout(resolve, 300));
    window.webContents.send('gamepad-button', 'guide');
    await until(() => js("document.querySelector('#settings-dialog').open"), 'native guide opens settings');
    await press(MENU);
    assert.equal(await js("document.querySelector('#settings-dialog').open"), true, 'immediate Chromium button 16 is deduplicated');
    await new Promise(resolve => setTimeout(resolve, 300));
    window.webContents.send('gamepad-button', 'guide');
    await until(() => js("!document.querySelector('#settings-dialog').open"), 'second native guide closes settings');

    console.log('gamepad UI checks passed');
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});

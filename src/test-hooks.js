'use strict';
// Dev-only hooks (never loaded in packaged builds): UI smoke test,
// screenshots, autoconnect for two-instance session proof, WebRTC proof.
const { BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

function maybeRun({ app, getWindow, connectController }) {
  const env = process.env;
  if (!env.PAIRVELO_SMOKE && !env.PAIRVELO_SHOT && !env.PAIRVELO_WEBRTC_TEST && !env.PAIRVELO_AUTOCONNECT) return;

  if (env.PAIRVELO_WEBRTC_TEST) {
    runWebrtcTest(app);
    return;
  }
  const win = getWindow();
  if (!win) return;
  const consoleErrors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  if (env.PAIRVELO_SHOT) win.setSize(1180, 1020);
  win.webContents.once('did-finish-load', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(Number(env.PAIRVELO_SHOT_DELAY || 2500));
    if (env.PAIRVELO_AUTOCONNECT) {
      const [ip, port, code] = env.PAIRVELO_AUTOCONNECT.split(':');
      connectController({ ip, port: Number(port), code });
      await wait(Number(env.PAIRVELO_SESSION_WAIT || 6000));
    }
    if (env.PAIRVELO_SHOT_STAGE === 'settings') {
      await win.webContents.executeJavaScript("document.getElementById('settings-gear').click()");
      await wait(700);
    }
    if (env.PAIRVELO_SMOKE) {
      const checks = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const out = {};
        const gear = document.getElementById('settings-gear');
        const modal = document.getElementById('settings-modal');
        out.title = document.title;
        out.brand = document.querySelector('.brand-name').textContent;
        out.code = document.getElementById('pairing-code').textContent;
        out.codeValid = /^[0-9]{6}$/.test(out.code);
        out.hostToggle = !!document.getElementById('host-enabled');
        out.connectBtn = !!document.getElementById('connect-btn');
        out.deviceList = !!document.getElementById('device-list');
        out.noTabs = !document.getElementById('tab-home') &&
          !document.getElementById('tab-settings') && !document.querySelector('.tabs');
        out.gearLabel = gear.getAttribute('aria-label');
        const gearRect = gear.getBoundingClientRect();
        out.gearRound = Math.abs(gearRect.width - gearRect.height) < 1 && gearRect.width <= 48;
        out.popupClosedAtStart = !modal.classList.contains('open');
        // Open via the gear; main UI stays underneath (one UI, no page swap).
        gear.click();
        await wait(350);
        out.popupOpen = modal.classList.contains('open') &&
          getComputedStyle(modal).visibility === 'visible';
        out.homeStillVisible = !document.getElementById('view-home').classList.contains('hidden');
        out.focusInPopup = modal.contains(document.activeElement);
        out.permissionHelp = document.getElementById('permission-help').textContent.length > 40;
        // Change a setting inside the popup; main-UI toggle must sync.
        const original = document.getElementById('settings-view-only').checked;
        document.getElementById('settings-view-only').click();
        await wait(500);
        out.changedInPopup = document.getElementById('settings-view-only').checked === !original;
        out.syncedToMain = document.getElementById('view-only').checked === !original;
        // Close with Esc; focus returns to the gear.
        document.dispatchEvent(new KeyboardEvent('keydown',
          { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(350);
        out.closedByEsc = !modal.classList.contains('open');
        out.focusBackToGear = document.activeElement === gear;
        // Reopen: the change persisted.
        gear.click();
        await wait(350);
        out.persistedOnReopen =
          document.getElementById('settings-view-only').checked === !original;
        // Close by clicking the backdrop outside the card.
        modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(350);
        out.closedByClickOutside = !modal.classList.contains('open');
        // Restore the original value and close via the X button.
        gear.click();
        await wait(350);
        document.getElementById('settings-view-only').click();
        await wait(500);
        out.restored = document.getElementById('settings-view-only').checked === original &&
          document.getElementById('view-only').checked === original;
        document.getElementById('settings-close').click();
        await wait(350);
        out.closedByX = !modal.classList.contains('open');
        out.homeVisible = !document.getElementById('view-home').classList.contains('hidden');
        // Saved devices: add one through the form, see its row, remove it.
        document.getElementById('add-device-btn').click();
        await wait(200);
        out.addFormOpen = !document.getElementById('device-form').classList.contains('hidden');
        document.getElementById('device-form-name').value = 'Smoke PC';
        document.getElementById('device-form-ip').value = '192.168.1.50';
        document.getElementById('device-form-save').click();
        await wait(500);
        const row = document.querySelector('.saved-device');
        out.savedRowVisible = !!row && row.textContent.includes('Smoke PC') &&
          row.textContent.includes('192.168.1.50');
        out.savedStatus = row ? row.querySelector('.status-pill').textContent : '';
        out.savedReconnectBtn = !!(row && row.querySelector('.saved-connect'));
        if (row) row.querySelector('.mini-icon-btn.danger').click();
        await wait(500);
        out.savedRemoved = !document.querySelector('.saved-device');
        // Trusted devices section lives inside the settings popup.
        gear.click();
        await wait(350);
        out.trustedSection = document.getElementById('settings-modal').textContent
          .includes('Trusted devices') && !!document.getElementById('trusted-list');
        document.dispatchEvent(new KeyboardEvent('keydown',
          { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(350);
        out.displayOptions = document.getElementById('display-select').options.length;
        out.inputStatus = document.getElementById('input-status').textContent;
        return out;
      })()`);
      checks.consoleErrors = consoleErrors;
      const ok = checks.title === 'Pairvelo' && checks.brand === 'Pairvelo' && checks.codeValid &&
        checks.noTabs && checks.gearLabel === 'Settings' && checks.gearRound &&
        checks.popupClosedAtStart && checks.popupOpen && checks.homeStillVisible &&
        checks.focusInPopup && checks.permissionHelp && checks.changedInPopup &&
        checks.syncedToMain && checks.closedByEsc && checks.focusBackToGear &&
        checks.persistedOnReopen && checks.closedByClickOutside && checks.restored &&
        checks.closedByX && checks.homeVisible && checks.addFormOpen &&
        checks.savedRowVisible && checks.savedReconnectBtn && checks.savedRemoved &&
        checks.trustedSection && consoleErrors.length === 0;
      console.log('SMOKE_JSON ' + JSON.stringify({ ok, ...checks }));
      app.exit(ok ? 0 : 1);
      return;
    }
    if (env.PAIRVELO_SHOT) {
      const image = await win.webContents.capturePage();
      fs.mkdirSync(path.dirname(env.PAIRVELO_SHOT), { recursive: true });
      fs.writeFileSync(env.PAIRVELO_SHOT, image.toPNG());
      console.log('SHOT_SAVED ' + env.PAIRVELO_SHOT);
      app.exit(0);
    }
  });
}

function runWebrtcTest(app) {
  const results = {};
  const windows = {};
  ipcMain.on('test-signal', (_e, payload) => {
    const other = payload.from === 'a' ? 'b' : 'a';
    if (windows[other] && !windows[other].isDestroyed()) {
      windows[other].webContents.send('test-signal', payload);
    }
  });
  ipcMain.on('test-result', (_e, result) => {
    results[result.role] = result;
    if (results.a && results.b) finish();
  });
  for (const role of ['a', 'b']) {
    windows[role] = new BrowserWindow({
      show: false, width: 400, height: 300,
      webPreferences: { nodeIntegration: true, contextIsolation: false },
    });
    windows[role].loadFile(path.join(__dirname, 'renderer', 'webrtc-test.html'), { query: { role } });
  }
  const timer = setTimeout(finish, 20000);
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    const ok = !!(results.a && results.b &&
      results.b.trackReceived &&
      results.b.dataReceived && results.b.dataReceived.includes('mouse-move') &&
      results.a.dataReceived && results.a.dataReceived.includes('pong'));
    console.log('WEBRTC_JSON ' + JSON.stringify({ ok, results }));
    app.exit(ok ? 0 : 1);
  }
}
module.exports = { maybeRun };

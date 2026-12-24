'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pairvelo', {
  getState: () => ipcRenderer.invoke('get-state'),
  updateSettings: (partial) => ipcRenderer.invoke('update-settings', partial),
  rotateCode: () => ipcRenderer.invoke('rotate-code'),
  listDisplays: () => ipcRenderer.invoke('list-displays'),
  setDisplay: (sourceId, displayId) => ipcRenderer.invoke('set-display', { sourceId, displayId }),
  respondIncoming: (accept) => ipcRenderer.invoke('respond-incoming', accept),
  stopHostSession: () => ipcRenderer.invoke('stop-host-session'),
  connect: (target) => ipcRenderer.invoke('connect', target),
  connectSaved: (id) => ipcRenderer.invoke('connect-saved', id),
  addSavedDevice: (input) => ipcRenderer.invoke('add-saved-device', input),
  renameSavedDevice: (id, name) => ipcRenderer.invoke('rename-saved-device', { id, name }),
  removeSavedDevice: (id) => ipcRenderer.invoke('remove-saved-device', id),
  revokeTrustedDevice: (id) => ipcRenderer.invoke('revoke-trusted-device', id),
  disconnectController: () => ipcRenderer.invoke('disconnect-controller'),
  sendSignal: (direction, msg) => ipcRenderer.invoke('send-signal', { direction, msg }),
  sendInput: (msg) => ipcRenderer.invoke('send-input', msg),
  clipboardRead: () => ipcRenderer.invoke('clipboard-read'),
  clipboardWrite: (text) => ipcRenderer.invoke('clipboard-write', text),
  refreshDiscovery: () => ipcRenderer.invoke('refresh-discovery'),
  openPermissionSettings: (kind) => ipcRenderer.invoke('open-permission-settings', kind),
  bannerStop: () => ipcRenderer.invoke('stop-host-session'),
  onEvent: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('pairvelo-event', listener);
    return () => ipcRenderer.removeListener('pairvelo-event', listener);
  },
});

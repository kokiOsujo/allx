const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('allx', {
  desktop: true,
  livepixGet: () => ipcRenderer.invoke('livepix:get'),
  livepixSave: (c) => ipcRenderer.invoke('livepix:save', c),
  livepixOff: () => ipcRenderer.invoke('livepix:off'),
  testAlert: (m) => ipcRenderer.invoke('alert:test', m),
  overlayUrl: () => ipcRenderer.invoke('overlay:url'),
  premiumGet: () => ipcRenderer.invoke('premium:get'),
  premiumActivate: (k) => ipcRenderer.invoke('premium:activate', k),
  premiumRemove: () => ipcRenderer.invoke('premium:remove'),
  version: () => ipcRenderer.invoke('app:version'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  on: (ch, fn) => { if (/^(livepix:(status|message|history)|update:status)$/.test(ch)) ipcRenderer.on(ch, (e, d) => fn(d)); }
});

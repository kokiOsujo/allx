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
  push: (ch, m) => ipcRenderer.invoke('overlay:push', ch, m),
  hotkeys: (on) => ipcRenderer.invoke('hotkeys:set', on),
  notify: (o) => ipcRenderer.invoke('notify', o),
  showItem: (p) => ipcRenderer.invoke('shell:show', p),
  clipVertical: (p) => ipcRenderer.invoke('clip:vertical', p),
  remoteStart: () => ipcRenderer.invoke('remote:start'),
  remoteStop: () => ipcRenderer.invoke('remote:stop'),
  remoteState: (s) => ipcRenderer.invoke('remote:state', s),
  on: (ch, fn) => { if (/^(livepix:(status|message|history)|update:status|hotkey|remote:act)$/.test(ch)) ipcRenderer.on(ch, (e, d) => fn(d)); }
});

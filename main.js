const { app, BrowserWindow, Menu, shell, ipcMain, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
let autoUpdater = null;
try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) {}

const PORT = 4466;
let win = null;
const sseClients = new Set();

/* ---------- servidor local do alerta (vira Fonte de Navegador no OBS) ---------- */
function startOverlayServer() {
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write(': ok\n\n');
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return;
    }
    const files = { '/alerta': ['alerta.html', 'text/html; charset=utf-8'], '/frame.webp': ['frame.webp', 'image/webp'] };
    const f = files[url];
    if (!f) { res.writeHead(404); return res.end('ALL.x'); }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(__dirname, 'src', f[0])).pipe(res);
  });
  srv.on('error', (e) => console.error('overlay server', e.message));
  srv.listen(PORT, '127.0.0.1');
}
function pushAlert(m) {
  const data = 'data: ' + JSON.stringify(m) + '\n\n';
  for (const c of sseClients) { try { c.write(data); } catch (e) {} }
}

/* ---------- LivePix (API oficial, OAuth2 client_credentials, escopo messages:read) ---------- */
const cfgFile = () => path.join(app.getPath('userData'), 'livepix.bin');
function saveCfg(o) {
  const txt = JSON.stringify(o);
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(txt) : Buffer.from(txt);
  fs.writeFileSync(cfgFile(), buf);
}
function loadCfg() {
  try {
    const buf = fs.readFileSync(cfgFile());
    return JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString());
  } catch (e) { return null; }
}
const LP = { cfg: null, token: null, exp: 0, seen: new Set(), primed: false, timer: null, status: 'off' };
function lpStatus(s, detail) { LP.status = s; win && win.webContents.send('livepix:status', { status: s, detail: detail || '' }); }
async function lpToken() {
  if (LP.token && Date.now() < LP.exp - 60000) return LP.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: LP.cfg.clientId, client_secret: LP.cfg.clientSecret, scope: 'messages:read' });
  const r = await fetch('https://oauth.livepix.gg/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new Error('login LivePix recusado (' + r.status + ')');
  const j = await r.json();
  LP.token = j.access_token; LP.exp = Date.now() + (j.expires_in || 3600) * 1000;
  return LP.token;
}
async function lpPoll() {
  try {
    const t = await lpToken();
    const r = await fetch('https://api.livepix.gg/v2/messages?limit=20&page=1', { headers: { Authorization: 'Bearer ' + t } });
    if (r.status === 401) { LP.token = null; throw new Error('token expirado'); }
    if (!r.ok) throw new Error('LivePix respondeu ' + r.status);
    const j = await r.json();
    const list = (j.data || []).slice().reverse();
    const fresh = [];
    for (const m of list) { if (!LP.seen.has(m.id)) { LP.seen.add(m.id); if (LP.primed && !m.flagged) fresh.push(m); } }
    if (!LP.primed) { LP.primed = true; win && win.webContents.send('livepix:history', list.slice(-6).reverse()); }
    for (const m of fresh) {
      const a = { id: m.id, username: m.username, message: m.message, amount: m.amount, currency: m.currency, duration: LP.cfg.duration || 8 };
      pushAlert(a); win && win.webContents.send('livepix:message', a);
    }
    if (LP.status !== 'ok') lpStatus('ok');
  } catch (e) { lpStatus('error', e.message); }
}
function lpStart() {
  clearInterval(LP.timer); LP.primed = false; LP.seen.clear(); LP.token = null;
  if (!LP.cfg || !LP.cfg.clientId || !LP.cfg.clientSecret) { lpStatus('off'); return; }
  lpStatus('connecting'); lpPoll(); LP.timer = setInterval(lpPoll, 5000);
}

ipcMain.handle('livepix:get', () => { const c = loadCfg(); return c ? { clientId: c.clientId, hasSecret: !!c.clientSecret, duration: c.duration || 8, status: LP.status } : null; });
ipcMain.handle('livepix:save', (e, c) => {
  const old = loadCfg() || {};
  LP.cfg = { clientId: c.clientId, clientSecret: c.clientSecret || old.clientSecret, duration: c.duration || 8 };
  saveCfg(LP.cfg); lpStart(); return true;
});
ipcMain.handle('livepix:off', () => { try { fs.unlinkSync(cfgFile()); } catch (e) {} LP.cfg = null; lpStart(); return true; });
ipcMain.handle('alert:test', (e, m) => { pushAlert(m); return sseClients.size; });
ipcMain.handle('overlay:url', () => `http://127.0.0.1:${PORT}/alerta`);

/* ---------- Premium (keys assinadas Ed25519, verificadas offline) ---------- */
const PUB_RAW = '7lDA6fJD/YPWHLwp2fnlXO/iL7BTumRAL5+pep49FNg=';
const PUB = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(PUB_RAW, 'base64')]), format: 'der', type: 'spki' });
const licFile = () => path.join(app.getPath('userData'), 'premium.key');
const b64u = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function checkKey(key) {
  try {
    key = String(key || '').trim();
    const m = key.match(/^ALLX-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
    if (!m) return { ok: false, why: 'Formato de key inválido.' };
    const payload = b64u(m[1]);
    if (!crypto.verify(null, payload, PUB, b64u(m[2]))) return { ok: false, why: 'Essa key não é válida.' };
    const p = JSON.parse(payload.toString());
    if (p.e && Date.now() > p.e) return { ok: false, why: 'Essa key já expirou.' };
    return { ok: true, name: p.n || '', features: p.f || [], expires: p.e || 0 };
  } catch (e) { return { ok: false, why: 'Essa key não é válida.' }; }
}
function premiumState() { try { const k = fs.readFileSync(licFile(), 'utf8'); const r = checkKey(k); return r.ok ? r : { ok: false }; } catch (e) { return { ok: false }; } }
ipcMain.handle('premium:get', () => premiumState());
ipcMain.handle('premium:activate', (e, key) => { const r = checkKey(key); if (r.ok) fs.writeFileSync(licFile(), String(key).trim()); return r; });
ipcMain.handle('premium:remove', () => { try { fs.unlinkSync(licFile()); } catch (e) {} return { ok: false }; });

/* ---------- Atualização automática (GitHub Releases) ---------- */
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:install', () => { if (autoUpdater) autoUpdater.quitAndInstall(false, true); });
ipcMain.handle('update:check', async () => { if (!autoUpdater || !app.isPackaged) return 'dev'; try { const r = await autoUpdater.checkForUpdates(); return r && r.updateInfo ? r.updateInfo.version : 'ok'; } catch (e) { return 'erro'; } });
function setupUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (i) => win && win.webContents.send('update:status', { state: 'downloading', version: i.version }));
  autoUpdater.on('download-progress', (p) => win && win.webContents.send('update:status', { state: 'progress', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => win && win.webContents.send('update:status', { state: 'ready', version: i.version, notes: typeof i.releaseNotes === 'string' ? i.releaseNotes.replace(/<[^>]+>/g, '').slice(0, 300) : '' }));
  autoUpdater.on('error', () => {});
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000); setInterval(check, 30 * 60 * 1000);
}

/* ---------- janela ---------- */
function create() {
  const splash = new BrowserWindow({ width: 520, height: 380, frame: false, transparent: true, resizable: false, movable: true, alwaysOnTop: true, skipTaskbar: false, center: true, show: true, backgroundColor: '#00000000', icon: path.join(__dirname, 'src', 'icon.png'), webPreferences: { contextIsolation: true } });
  splash.loadFile(path.join(__dirname, 'src', 'splash.html'));
  const t0 = Date.now();
  win = new BrowserWindow({
    show: false,
    width: 1440, height: 900, minWidth: 980, minHeight: 640,
    title: 'ALL.x', backgroundColor: '#F6F3EE', autoHideMenuBar: true,
    icon: path.join(__dirname, 'src', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, preload: path.join(__dirname, 'preload.js') }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/popout|live_chat|\/chat/.test(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 420, height: 760, autoHideMenuBar: true, title: 'Chat · ALL.x', alwaysOnTop: false } };
    }
    shell.openExternal(url); return { action: 'deny' };
  });
  win.webContents.on('did-finish-load', () => { LP.cfg = loadCfg(); lpStart(); });
  win.once('ready-to-show', () => {
    const wait = Math.max(0, 3700 - (Date.now() - t0));
    setTimeout(() => {
      if (!splash.isDestroyed()) splash.webContents.executeJavaScript('window.splashDone && splashDone()').catch(() => {});
      setTimeout(() => { win.show(); win.focus(); if (!splash.isDestroyed()) splash.close(); }, 800);
    }, wait);
  });
}
app.whenReady().then(() => { startOverlayServer(); create(); setupUpdater(); });
app.on('window-all-closed', () => app.quit());

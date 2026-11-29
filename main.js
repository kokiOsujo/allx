const { app, BrowserWindow, Menu, Tray, nativeImage, shell, ipcMain, safeStorage, globalShortcut, Notification } = require('electron');
let tray = null, quitting = false, trayTold = false;
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on('before-quit', () => { quitting = true; try { obsCloseIfOurs(); } catch (e) {} });
const os = require('os');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
let autoUpdater = null;
try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) {}

const PORT = 4466;
let win = null;
const sseClients = new Set();
const chans = { pix: new Set(), count: new Set(), goal: new Set() };
const lastState = {};

/* ---------- servidor local do alerta (vira Fonte de Navegador no OBS) ---------- */
function startOverlayServer() {
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/events' || url.startsWith('/events/')) {
      const ch = url.split('/')[2] || 'pix';
      const set = chans[ch] || chans.pix;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      res.write(': ok\n\n');
      if (ch !== 'pix' && lastState[ch]) res.write('data: ' + JSON.stringify(lastState[ch]) + '\n\n');
      set.add(res); if (ch === 'pix') sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); set.delete(res); sseClients.delete(res); });
      return;
    }
    const files = { '/alerta': ['alerta.html', 'text/html; charset=utf-8'], '/frame.webp': ['frame.webp', 'image/webp'], '/contagem': ['contagem.html', 'text/html; charset=utf-8'], '/meta': ['meta.html', 'text/html; charset=utf-8'] };
    const f = files[url];
    if (!f) { res.writeHead(404); return res.end('ALL.x'); }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(__dirname, 'src', f[0])).pipe(res);
  });
  srv.on('error', (e) => console.error('overlay server', e.message));
  srv.listen(PORT, '127.0.0.1');
}
function pushCh(ch, m) {
  lastState[ch] = m;
  const data = 'data: ' + JSON.stringify(m) + '\n\n';
  for (const c of chans[ch] || []) { try { c.write(data); } catch (e) {} }
}
ipcMain.handle('overlay:push', (e, ch, m) => { pushCh(ch, m); return (chans[ch] || new Set()).size; });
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
let LPAPP = {}; try { LPAPP = JSON.parse(fs.readFileSync(path.join(__dirname, 'lp.json'), 'utf8')); } catch (e) {}
const LP_REDIR = 'http://127.0.0.1:4468/livepix/callback';
async function lpOauth(params) {
  const body = new URLSearchParams(Object.assign({ client_id: LPAPP.id, client_secret: LPAPP.secret }, params));
  const r = await fetch('https://oauth.livepix.gg/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new Error('LivePix recusou (' + r.status + ')');
  return r.json();
}
function lpLogin(withOffline = true) {
  return new Promise((resolve) => {
    if (!LPAPP.id) return resolve({ ok: false, error: 'Entrar com LivePix ainda não está ativo nesta versão.' });
    const state = require('crypto').randomBytes(12).toString('hex');
    const srv = require('http').createServer(async (q, s) => {
      const u = new URL(q.url, 'http://127.0.0.1');
      if (u.pathname !== '/livepix/callback') { s.writeHead(404); return s.end(); }
      const page = (t) => { s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); s.end(`<body style="font-family:sans-serif;background:#15161c;color:#fff;display:grid;place-items:center;height:100vh"><h2>${t}</h2></body>`); };
      srv.close(); clearTimeout(to);
      if (u.searchParams.get('error') === 'invalid_scope' && withOffline) { page('Só um instante…'); return resolve(await lpLogin(false)); }
      if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) { page('Não deu certo. Volte ao ALL.x e tente de novo.'); return resolve({ ok: false, error: 'login cancelado' }); }
      try {
        const j = await lpOauth({ grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: LP_REDIR });
        const old = loadCfg() || {};
        LP.cfg = { mode: 'oauth', access: j.access_token, refresh: j.refresh_token || '', exp: Date.now() + (j.expires_in || 3600) * 1000, duration: old.duration || 8 };
        saveCfg(LP.cfg); lpStart(); page('Pronto! Pode voltar pro ALL.x ✓'); win && (win.show(), win.focus()); resolve({ ok: true });
      } catch (e) { page('Não deu certo: ' + e.message); resolve({ ok: false, error: e.message }); }
    });
    const to = setTimeout(() => { srv.close(); resolve({ ok: false, error: 'tempo esgotado' }); }, 5 * 60000);
    srv.on('error', () => resolve({ ok: false, error: 'porta 4468 ocupada' }));
    srv.listen(4468, '127.0.0.1', () => {
      const p = new URLSearchParams({ client_id: LPAPP.id, redirect_uri: LP_REDIR, response_type: 'code', scope: withOffline ? 'messages:read offline_access' : 'messages:read', state });
      shell.openExternal('https://oauth.livepix.gg/oauth2/auth?' + p);
    });
  });
}
async function lpToken() {
  if (LP.cfg && LP.cfg.mode === 'oauth') {
    if (LP.cfg.access && Date.now() < LP.cfg.exp - 60000) return LP.cfg.access;
    if (!LP.cfg.refresh) throw new Error('a sessão da LivePix expirou, clique em Entrar com LivePix');
    const j = await lpOauth({ grant_type: 'refresh_token', refresh_token: LP.cfg.refresh });
    Object.assign(LP.cfg, { access: j.access_token, refresh: j.refresh_token || LP.cfg.refresh, exp: Date.now() + (j.expires_in || 3600) * 1000 }); saveCfg(LP.cfg);
    return LP.cfg.access;
  }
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
    if (r.status === 401) { LP.token = null; if (LP.cfg.mode === 'oauth') LP.cfg.exp = 0; throw new Error('token expirado'); }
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
  if (!LP.cfg || (LP.cfg.mode !== 'oauth' && (!LP.cfg.clientId || !LP.cfg.clientSecret))) { lpStatus('off'); return; }
  lpStatus('connecting'); lpPoll(); LP.timer = setInterval(lpPoll, 5000);
}

ipcMain.handle('livepix:get', () => { const c = loadCfg(); return c ? { oauth: c.mode === 'oauth', loginReady: !!LPAPP.id, clientId: c.clientId, hasSecret: !!c.clientSecret, duration: c.duration || 8, status: LP.status } : null; });
ipcMain.handle('livepix:save', (e, c) => {
  const old = loadCfg() || {};
  LP.cfg = c.durOnly && old.mode ? Object.assign(old, { duration: c.duration || 8 }) : { clientId: c.clientId, clientSecret: c.clientSecret || old.clientSecret, duration: c.duration || 8 };
  saveCfg(LP.cfg); lpStart(); return true;
});
ipcMain.handle('livepix:ready', () => !!LPAPP.id);
ipcMain.handle('livepix:login', () => lpLogin());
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
    if (p.i && REVOKED.has(String(p.i))) return { ok: false, why: 'Essa key foi removida pelo criador.' };
    return { ok: true, name: p.n || '', features: p.f || [], expires: p.e || 0, id: p.i || 0 };
  } catch (e) { return { ok: false, why: 'Essa key não é válida.' }; }
}
/* keys removidas: lista pública no repositório de downloads */
const REV_URL = 'https://raw.githubusercontent.com/kokiOsujo/allx-app/main/revoked.json';
const revFile = () => path.join(app.getPath('userData'), 'revoked.json');
let REVOKED = new Set();
function loadRevoked() { try { REVOKED = new Set((JSON.parse(fs.readFileSync(revFile(), 'utf8')).revoked || []).map(String)); } catch (e) {} }
async function syncRevoked() {
  try {
    const r = await fetch(REV_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json(); if (!Array.isArray(j.revoked)) return;
    const before = premiumState().ok;
    fs.writeFileSync(revFile(), JSON.stringify({ revoked: j.revoked }));
    REVOKED = new Set(j.revoked.map(String));
    if (before && !premiumState().ok && win) win.webContents.send('premium:changed', premiumState());
  } catch (e) {}
}
function premiumState() { try { const k = fs.readFileSync(licFile(), 'utf8'); const r = checkKey(k); return r.ok ? r : { ok: false }; } catch (e) { return { ok: false }; } }
ipcMain.handle('premium:get', () => premiumState());
ipcMain.handle('premium:activate', (e, key) => { const r = checkKey(key); if (r.ok) fs.writeFileSync(licFile(), String(key).trim()); return r; });
ipcMain.handle('premium:remove', () => { try { fs.unlinkSync(licFile()); } catch (e) {} return { ok: false }; });

/* ---------- Atualização automática (GitHub Releases) ---------- */
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:install', () => { quitting = true; if (autoUpdater) autoUpdater.quitAndInstall(false, true); });
ipcMain.handle('update:check', async () => { if (!autoUpdater || !app.isPackaged) return 'dev'; try { const r = await autoUpdater.checkForUpdates(); return r && r.updateInfo ? r.updateInfo.version : 'ok'; } catch (e) { return 'erro'; } });
function setupUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (i) => win && win.webContents.send('update:status', { state: 'downloading', version: i.version }));
  autoUpdater.on('download-progress', (p) => win && win.webContents.send('update:status', { state: 'progress', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => win && win.webContents.send('update:status', { state: 'ready', version: i.version, notes: typeof i.releaseNotes === 'string' ? i.releaseNotes.replace(/<[^>]+>/g, '').slice(0, 300) : '' }));
  autoUpdater.on('error', (e) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'update.log'), new Date().toISOString() + ' ' + (e && e.message || e) + '\n'); } catch (_) {} win && win.webContents.send('update:status', { state: 'error' }); });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 4000); setInterval(check, 15 * 60 * 1000);
}

/* ---------- Atalhos globais (funcionam com o jogo aberto) ---------- */
const HK = ['M', 'C', 'B', 'R', 'K', 'S', 'P', 'F', 'L', 'G', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
ipcMain.handle('hotkeys:set', (e, on) => {
  globalShortcut.unregisterAll();
  if (!on) return { ok: true, n: 0 };
  let n = 0, fail = [];
  for (const k of HK) {
    try { const ok = globalShortcut.register('Control+Alt+' + k, () => win && win.webContents.send('hotkey', k)); if (ok) n++; else fail.push(k); } catch (err) { fail.push(k); }
  }
  return { ok: true, n, fail };
});
app.on('will-quit', () => globalShortcut.unregisterAll());

/* ---------- Notificação do Windows ---------- */
ipcMain.handle('notify', (e, o) => {
  if (!Notification.isSupported()) return false;
  const n = new Notification({ title: o.title || 'ALL.x', body: o.body || '', silent: !!o.silent, icon: path.join(__dirname, 'src', 'icon.png') });
  if (o.open) n.on('click', () => shell.showItemInFolder(o.open));
  n.show(); return true;
});
ipcMain.handle('shell:show', (e, p) => { if (p) shell.showItemInFolder(p); });

/* ---------- Clipe vertical (TikTok / Shorts / Reels) ---------- */
function ffmpegPath() {
  try { return require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked'); } catch (e) { return null; }
}
ipcMain.handle('clip:vertical', (e, input) => new Promise((resolve) => {
  const ff = ffmpegPath();
  if (!ff || !input || !fs.existsSync(input)) return resolve({ ok: false, why: 'arquivo do replay não encontrado' });
  const out = input.replace(/\.[^.\\/]+$/, '') + '_vertical.mp4';
  const vf = '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:6,eq=brightness=-0.08[bg];[0:v]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]';
  const p = spawn(ff, ['-y', '-i', input, '-filter_complex', vf, '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out], { windowsHide: true });
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-400); });
  p.on('error', (x) => resolve({ ok: false, why: x.message }));
  p.on('close', (code) => resolve(code === 0 ? { ok: true, out } : { ok: false, why: 'ffmpeg ' + code }));
}));

/* ---------- Controle pelo celular (Wi-Fi) ---------- */
let remote = { srv: null, token: null, state: {}, pending: new Map() };
function lanIPs() {
  const bad = /vethernet|virtual|vmware|vbox|hyper-v|wsl|docker|loopback|bluetooth|tailscale|zerotier|hamachi|radmin|vpn/i;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) {
    if (a.family !== 'IPv4' || a.internal || /^169\./.test(a.address)) continue;
    let score = 0;
    if (/^192\.168\./.test(a.address)) score += 3; else if (/^10\./.test(a.address)) score += 2; else if (/^172\./.test(a.address)) score += 1;
    if (/wi-?fi|wlan|wireless|ethernet|eth|en0|en1/i.test(name)) score += 2;
    if (bad.test(name)) score -= 5;
    out.push({ ip: a.address, name, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.length ? out : [{ ip: '127.0.0.1', name: 'local', score: 0 }];
}
const RPORT = 4467;
ipcMain.handle('remote:state', (e, st) => { remote.state = st; });
ipcMain.handle('remote:start', async () => {
  if (!remote.token) remote.token = crypto.randomBytes(4).toString('hex');
  if (!remote.srv) {
    remote.srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.searchParams.get('t') !== remote.token) { res.writeHead(403); return res.end('ALL.x: link inválido'); }
      if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return fs.createReadStream(path.join(__dirname, 'src', 'controle.html')).pipe(res); }
      if (u.pathname === '/icon.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return fs.createReadStream(path.join(__dirname, 'src', 'icon.png')).pipe(res); }
      if (u.pathname === '/api/state') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(remote.state)); }
      if (u.pathname === '/api/act' && req.method === 'POST') {
        let b = ''; req.on('data', (d) => { b += d; if (b.length > 2000) req.destroy(); });
        req.on('end', () => { try { const a = JSON.parse(b).a; win && win.webContents.send('remote:act', String(a)); } catch (x) {} res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
        return;
      }
      res.writeHead(404); res.end();
    });
    remote.srv.on('error', () => {});
    remote.srv.listen(RPORT, '0.0.0.0');
  }
  const list = [];
  for (const n of lanIPs()) {
    const url = `http://${n.ip}:${RPORT}/?t=${remote.token}`;
    let qr = '';
    try { qr = await require('qrcode').toDataURL(url, { margin: 1, width: 360, color: { dark: '#1C1E22', light: '#FFFFFF' } }); } catch (e) {}
    list.push({ ip: n.ip, name: n.name, url, qr });
  }
  return { list, url: list[0].url, qr: list[0].qr };
});
ipcMain.handle('remote:stop', () => { if (remote.srv) { remote.srv.close(); remote.srv = null; } remote.token = null; return true; });


function showWin() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
async function trayQuit() {
  let busy = false;
  try { busy = await win.webContents.executeJavaScript('!!(window.S&&(S.live||S.rec))'); } catch (e) {}
  if (busy) { const { dialog } = require('electron'); showWin();
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Continuar', 'Sair mesmo assim'], defaultId: 0, cancelId: 0, title: 'ALL.x', message: 'Você está ao vivo ou gravando.', detail: 'Se sair, o OBS continua transmitindo sem o ALL.x.' });
    if (r.response !== 1) return; OBSX.closeOnQuit = false; }
  quitting = true; app.quit();
}
function setupTray() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'src', 'icon.png')).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('ALL.x');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Abrir ALL.x', click: showWin },
      { type: 'separator' },
      { label: 'Sair', click: trayQuit }
    ]));
    tray.on('click', showWin);
    tray.on('double-click', showWin);
  } catch (e) {}
}

/* ---------- OBS junto ---------- */
const OBSX = { child: null, closeOnQuit: true };
function obsCandidates() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return [path.join(pf, 'obs-studio', 'bin', '64bit', 'obs64.exe'), path.join(pf86, 'obs-studio', 'bin', '64bit', 'obs64.exe'),
    path.join(pf86, 'Steam', 'steamapps', 'common', 'OBS Studio', 'bin', '64bit', 'obs64.exe'), path.join(pf, 'Steam', 'steamapps', 'common', 'OBS Studio', 'bin', '64bit', 'obs64.exe')];
}
function obsRegPath() {
  return new Promise((res) => {
    if (process.platform !== 'win32') return res(null);
    require('child_process').execFile('reg', ['query', 'HKLM\\SOFTWARE\\OBS Studio', '/ve'], { windowsHide: true }, (e, out) => {
      const m = !e && /REG_SZ\s+(.+)/.exec(out || ''); res(m ? path.join(m[1].trim(), 'bin', '64bit', 'obs64.exe') : null);
    });
  });
}
async function obsFind(custom) {
  const list = [custom, await obsRegPath(), ...obsCandidates()].filter(Boolean);
  for (const p of list) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return null;
}
function obsRunning() {
  return new Promise((res) => {
    if (process.platform !== 'win32') return res(false);
    require('child_process').execFile('tasklist', ['/FI', 'IMAGENAME eq obs64.exe', '/NH'], { windowsHide: true }, (e, out) => res(!e && /obs64\.exe/i.test(out || '')));
  });
}
function obsWsConfig() {
  // liga o servidor WebSocket do OBS (só com o OBS fechado) e devolve porta e senha
  try {
    const dir = path.join(app.getPath('appData'), 'obs-studio', 'plugin_config', 'obs-websocket');
    const f = path.join(dir, 'config.json');
    let c = {}; try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    let changed = false;
    if (!c.server_enabled) { c.server_enabled = true; changed = true; }
    if (!c.server_port) { c.server_port = 4455; changed = true; }
    if (c.auth_required === undefined) { c.auth_required = true; changed = true; }
    if (c.auth_required && !c.server_password) { c.server_password = crypto.randomBytes(12).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16); changed = true; }
    if (c.first_load === undefined || c.first_load) { c.first_load = false; changed = true; }
    if (c.alerts_enabled === undefined) c.alerts_enabled = false;
    if (changed) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(c, null, 2)); }
    return { port: String(c.server_port), pass: c.auth_required ? c.server_password : '' };
  } catch (e) { return null; }
}
ipcMain.handle('obs:status', async (e, custom) => ({ path: await obsFind(custom), running: await obsRunning() }));
ipcMain.handle('obs:launch', async (e, o = {}) => {
  const exe = await obsFind(o.custom); if (!exe) return { ok: false, why: 'notfound' };
  if (await obsRunning()) return { ok: true, already: true };
  const ws = obsWsConfig();
  const args = ['--disable-shutdown-check', '--disable-updater'];
  if (o.hide) args.push('--minimize-to-tray');
  try {
    if (o.admin && process.platform === 'win32') {
      const q = (x) => "'" + String(x).replace(/'/g, "''") + "'";
      OBSX.child = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Process -FilePath ${q(exe)} -WorkingDirectory ${q(path.dirname(exe))} -ArgumentList ${q(args.join(' '))} -Verb RunAs`], { detached: true, stdio: 'ignore', windowsHide: true });
      OBSX.admin = true;
    } else OBSX.child = spawn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false });
    OBSX.child.unref(); OBSX.closeOnQuit = o.close !== false;
    if (!OBSX.admin) OBSX.child.on('exit', () => { OBSX.child = null; });
  } catch (err) { return { ok: false, why: String(err.message || err) }; }
  return { ok: true, ws };
});
ipcMain.handle('obs:pick', async () => {
  const { dialog } = require('electron');
  const r = await dialog.showOpenDialog(win, { title: 'Onde está o obs64.exe?', filters: [{ name: 'OBS', extensions: ['exe'] }], properties: ['openFile'] });
  return r.canceled ? null : r.filePaths[0];
});
function obsCloseIfOurs() {
  if (!OBSX.child || !OBSX.closeOnQuit || process.platform !== 'win32') return;
  try { require('child_process').execFile('taskkill', OBSX.admin ? ['/IM', 'obs64.exe'] : ['/PID', String(OBSX.child.pid)], { windowsHide: true }); } catch (e) {}
}
const START_HIDDEN = process.argv.includes('--hidden');
ipcMain.handle('app:hidden', () => START_HIDDEN);
ipcMain.handle('win:show', () => { showWin(); });
ipcMain.handle('app:login', (e, on) => { try { app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }); return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin; } catch (_) { return false; } });
/* ---------- janela ---------- */
function create() {
  const splash = START_HIDDEN ? { isDestroyed: () => true, close() {}, loadFile() {}, webContents: {} } : new BrowserWindow({ width: 520, height: 380, frame: false, transparent: true, resizable: false, movable: true, alwaysOnTop: true, skipTaskbar: false, center: true, show: true, backgroundColor: '#00000000', icon: path.join(__dirname, 'src', 'icon.png'), webPreferences: { contextIsolation: true } });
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
  win.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault(); win.hide();
    if (!trayTold) { trayTold = true; try { if (tray.displayBalloon) tray.displayBalloon({ title: 'ALL.x continua aberto', content: 'Ele ficou aqui na bandeja. Clique no ícone pra voltar ou com o botão direito pra sair.', iconType: 'info' }); else new Notification({ title: 'ALL.x continua aberto', body: 'Ele ficou na bandeja. Clique no ícone pra voltar.' }).show(); } catch (_) {} }
  });
  win.once('ready-to-show', () => {
    const wait = START_HIDDEN ? 0 : Math.max(0, 3700 - (Date.now() - t0));
    setTimeout(() => {
      if (!splash.isDestroyed()) splash.webContents.executeJavaScript('window.splashDone && splashDone()').catch(() => {});
      setTimeout(() => { if (!START_HIDDEN) { win.show(); win.focus(); } if (!splash.isDestroyed()) splash.close(); }, 800);
    }, wait);
  });
}
app.whenReady().then(() => { setupTray(); loadRevoked(); startOverlayServer(); create(); setupUpdater(); setTimeout(syncRevoked, 8000); setInterval(syncRevoked, 3 * 3600e3); });
app.on('window-all-closed', () => { if (quitting || !tray) app.quit(); });

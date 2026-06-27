// main.cjs — Proceso principal de la app de escritorio Enith (Electron).
//  - Arranca el servidor embebido (Express + WebSocket) en el mismo proceso.
//  - Abre la ventana con el orbe (cargada desde http://127.0.0.1:<puerto>).
//  - Concede permisos de micrófono/cámara (macOS TCC + capa de Electron).
//  - Vive en la barra de menús (bandeja) y puede iniciarse al encender la compu.
//
// CommonJS a propósito: el resto del servidor es ESM y se carga con import()
// dinámico, que CommonJS sí permite.

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, session, systemPreferences, shell, desktopCapturer, screen, clipboard } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const net = require('node:net');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// Permite que el AudioContext de la escucha permanente corra sin un gesto del
// usuario (si no, queda "suspended" y la palabra de activación no oye nada).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let cursorWin = null;        // puntero visual propio de Enith (overlay transparente)
let tray = null;
let serverInfo = null;
let configStore = null;
let gimbalProc = null;       // daemon del gimbal (linkctl-daemon) arrancado por la app
let gimbalReady = false;     // ¿ya está escuchando en :9000?
app.isQuitting = false;

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

// Una sola instancia (app siempre activa).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  main();
}

async function main() {
  await app.whenReady();

  wireMediaPermissions();

  // Cargar el servidor (ESM) por import() dinámico.
  const { createConfigStore } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'config.js')).href);
  const { startServer } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'index.js')).href);

  configStore = createConfigStore(CONFIG_PATH);

  serverInfo = await startServer({
    configStore,
    port: 0, // puerto libre
    hooks: { onConfigChange: applyAutoLaunchFromConfig },
  });

  createWindow();
  createCursorWindow();   // puntero visual propio de Enith (overlay transparente)
  createTray();
  await ensureOSMediaAccess();
  applyAutoLaunchFromConfig(configStore.get());
  startGimbalDaemon();   // arranca el puente del gimbal automáticamente

  app.on('activate', () => showWindow());
}

// ---------- Permisos de medios ----------
function wireMediaPermissions() {
  const ses = session.defaultSession;
  const ok = (p) => p === 'media' || p === 'camera' || p === 'microphone' || p === 'ptz' || p === 'display-capture';
  ses.setPermissionCheckHandler((_wc, permission) => ok(permission));
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ok(permission)));
}

async function ensureOSMediaAccess() {
  if (process.platform !== 'darwin') return;
  try {
    if (systemPreferences.getMediaAccessStatus('microphone') !== 'granted')
      await systemPreferences.askForMediaAccess('microphone');
    if (systemPreferences.getMediaAccessStatus('camera') !== 'granted')
      await systemPreferences.askForMediaAccess('camera');
  } catch (e) { console.warn('[Enith] permisos de medios:', e?.message); }
}

// ---------- Ventana ----------
function createWindow() {
  const cfg = configStore.get();
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 820,
    minWidth: 480,
    minHeight: 520,
    show: false,
    backgroundColor: '#05060d',
    title: 'Enith',
    alwaysOnTop: true,    // overlay: Enith flota por delante de todo
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      webviewTag: true,   // navegador interno de Enith (<webview>)
    },
  });

  // Overlay "por delante de todo": flota sobre cualquier app, en todos los
  // Espacios e incluso sobre apps en pantalla completa y notificaciones; y con
  // setContentProtection NO aparece en sus propias capturas de pantalla, así que
  // cuando "mira la pantalla" ve lo que está DETRÁS de ella, no a sí misma.
  applyOverlay();

  mainWindow.loadURL(serverInfo.url);

  // Al (re)cargar la ventana, avísale del estado del puente del gimbal.
  mainWindow.webContents.on('did-finish-load', () => sendToRenderer('gimbal-ready', gimbalReady));

  mainWindow.once('ready-to-show', () => {
    // Si arranca al encender la compu, quedarse oculta en la bandeja.
    const launchedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin;
    if (!(cfg.startHidden && launchedAtLogin)) showWindow();
  });

  // La X oculta la ventana; la app sigue viva en la bandeja.
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) { e.preventDefault(); mainWindow.hide(); }
  });

  // macOS a veces baja el nivel al mostrarse por primera vez: reafirmar overlay.
  mainWindow.on('show', applyOverlay);

  // Abrir enlaces externos (p. ej. el Colab de openWakeWord) en el navegador.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) { shell.openExternal(url); return { action: 'deny' }; }
    return { action: 'allow' };
  });
}

// Aplica (o reafirma) el modo overlay: siempre encima de TODO, en todos los
// Espacios y excluida de las capturas de pantalla (no se ve a sí misma).
function applyOverlay() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.setAlwaysOnTop(true, 'screen-saver'); } catch {}
  try { mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  // NO setContentProtection: ennegrece la ventana en las capturas (Electron 41).
  // Para que Enith no se vea a sí misma, ocultamos sus ventanas al capturar.
}

// Vuelve TRANSPARENTES las ventanas de Enith (orbe + puntero) para una captura
// LIMPIA de lo que hay detrás, y luego las restaura. Usamos setOpacity(0) en vez
// de hide() para que NO parpadee: la ventana se queda en su sitio, solo invisible
// (verificado: opacity 0 se excluye de la captura y se ve lo de atrás).
function hideForCapture() {
  const m = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : null;
  const c = (cursorWin && !cursorWin.isDestroyed()) ? cursorWin : null;
  try { if (m) m.setOpacity(0); } catch {}
  try { if (c) c.setOpacity(0); } catch {}
  return () => {
    try { if (m) m.setOpacity(1); } catch {}
    try { if (c) c.setOpacity(1); } catch {}
  };
}

function showWindow() {
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();
  applyOverlay();
}

// ---------- Puntero PROPIO de Enith ----------
// Una ventana transparente del tamaño de la pantalla, SIEMPRE click-through, que
// dibuja un cursor grande de Enith donde ella va a actuar. Es su puntero
// independiente (visual): así ves dónde está sin que pelee con tu mouse real.
const CURSOR_HTML = `<!doctype html><meta charset=utf-8><style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;cursor:none}
  #c{position:fixed;left:0;top:0;width:48px;height:48px;margin:-24px 0 0 -24px;opacity:0;
     transition:left .26s cubic-bezier(.22,.61,.36,1),top .26s cubic-bezier(.22,.61,.36,1),opacity .14s;
     pointer-events:none;will-change:left,top}
  #ring{position:absolute;inset:0;border-radius:50%;border:3px solid #6fd6ff;box-shadow:0 0 20px #6fd6ff}
  #dot{position:absolute;left:50%;top:50%;width:11px;height:11px;margin:-5.5px 0 0 -5.5px;border-radius:50%;background:#6fd6ff;box-shadow:0 0 12px #6fd6ff}
  #lbl{position:absolute;left:56px;top:12px;white-space:nowrap;background:rgba(10,14,28,.92);color:#e8ecf5;
       font:600 12px -apple-system,system-ui,sans-serif;padding:4px 9px;border-radius:9px;border:1px solid rgba(111,214,255,.55)}
  #c.show{opacity:1}
  #c.click #ring{animation:pp .42s ease}
  @keyframes pp{0%{transform:scale(1)}45%{transform:scale(1.7)}100%{transform:scale(1)}}
</style><div id=c><div id=ring></div><div id=dot></div><span id=lbl></span></div><script>
  const {ipcRenderer}=require('electron');
  const c=document.getElementById('c'),lbl=document.getElementById('lbl');let hideT;
  ipcRenderer.on('cursor',(e,d)=>{
    if(d.visible===false){c.classList.remove('show');return;}
    clearTimeout(hideT);
    c.style.left=d.x+'px';c.style.top=d.y+'px';
    if(d.label){lbl.textContent=d.label;lbl.style.display='';}else{lbl.style.display='none';}
    c.classList.add('show');
    if(d.click){c.classList.remove('click');void c.offsetWidth;c.classList.add('click');}
    hideT=setTimeout(()=>c.classList.remove('show'),1600);
  });
</script>`;

function createCursorWindow() {
  if (cursorWin && !cursorWin.isDestroyed()) return;
  const disp = screen.getPrimaryDisplay();
  cursorWin = new BrowserWindow({
    x: disp.bounds.x, y: disp.bounds.y, width: disp.bounds.width, height: disp.bounds.height,
    frame: false, transparent: true, hasShadow: false, focusable: false, resizable: false,
    movable: false, skipTaskbar: true, fullscreenable: false, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false },
  });
  cursorWin.setIgnoreMouseEvents(true);                    // SIEMPRE click-through (solo visual)
  try { cursorWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
  try { cursorWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  // NO setContentProtection: en Electron 41 una ventana protegida sale como un
  // RECTÁNGULO NEGRO en las capturas; al ser pantalla completa, ennegrecería TODA
  // la captura. En su lugar ocultamos las ventanas durante la captura (ver IPC).
  cursorWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(CURSOR_HTML));
  cursorWin.once('ready-to-show', () => { try { cursorWin.showInactive(); } catch {} });
}

function showEnithCursor(x, y, opts = {}) {
  if (!cursorWin || cursorWin.isDestroyed()) return;
  const disp = screen.getPrimaryDisplay();
  cursorWin.webContents.send('cursor', { x: Math.round(x - disp.bounds.x), y: Math.round(y - disp.bounds.y), label: opts.label || '', click: !!opts.click, visible: true });
}
function hideEnithCursor() {
  if (cursorWin && !cursorWin.isDestroyed()) cursorWin.webContents.send('cursor', { visible: false });
}

// ---------- Bandeja (barra de menús) ----------
function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Enith');
  rebuildTrayMenu();
  tray.on('click', () => showWindow());
}

function rebuildTrayMenu() {
  const menu = Menu.buildFromTemplate([
    { label: 'Mostrar Enith', click: () => showWindow() },
    { label: 'Despertar / Dormir', click: () => sendToRenderer('tray-command', 'toggle-listen') },
    { label: 'Ajustes…', click: () => { showWindow(); sendToRenderer('tray-command', 'open-settings'); } },
    { type: 'separator' },
    { label: 'Salir', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ---------- Puente del gimbal (se arranca solo) ----------
function gimbalBinaryPath() {
  const candidates = [
    app.isPackaged
      ? path.join(process.resourcesPath, 'gimbal', 'linkctl-daemon')
      : path.join(__dirname, '..', 'resources', 'gimbal', 'linkctl-daemon'),
    path.join(os.homedir(), '.enith', 'insta360link-controller', 'host', 'linkctl-daemon', 'build', 'linkctl-daemon'),
  ];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
  return null;
}

// Mata cualquier daemon del gimbal huérfano (de un cierre anterior abrupto) para
// que no se acumulen y se peleen por la cámara del Insta360. Best-effort.
function killStrayGimbalDaemons() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  try { execFileSync('/usr/bin/pkill', ['-9', '-f', 'linkctl-daemon'], { stdio: 'ignore' }); } catch {}
}

function startGimbalDaemon() {
  if (gimbalProc) return;
  const bin = gimbalBinaryPath();
  if (!bin) { console.log('[Enith] daemon de gimbal no encontrado; el giro físico no estará disponible.'); return; }
  try { fs.chmodSync(bin, 0o755); } catch {}
  killStrayGimbalDaemons();   // limpia huérfanos antes de arrancar uno nuevo (1 solo daemon)
  try {
    gimbalProc = spawn(bin, [], { stdio: 'ignore', cwd: path.dirname(bin) });
  } catch (e) { console.error('[Enith] no pude arrancar el daemon del gimbal:', e.message); gimbalProc = null; return; }
  gimbalProc.on('exit', () => { gimbalProc = null; gimbalReady = false; sendToRenderer('gimbal-ready', false); });
  gimbalProc.on('error', (e) => { console.error('[Enith] daemon gimbal:', e.message); gimbalProc = null; });
  pollGimbalPort(0);
}

function pollGimbalPort(attempt) {
  if (!gimbalProc) return;
  const sock = net.connect({ host: '127.0.0.1', port: 9000 }, () => {
    sock.destroy();
    gimbalReady = true;
    sendToRenderer('gimbal-ready', true);
  });
  sock.on('error', () => {
    sock.destroy();
    if (attempt < 25 && gimbalProc) setTimeout(() => pollGimbalPort(attempt + 1), 400);
  });
}

function stopGimbalDaemon() {
  if (gimbalProc) { try { gimbalProc.kill('SIGKILL'); } catch {} gimbalProc = null; gimbalReady = false; }
  killStrayGimbalDaemons();   // por si quedó alguno suelto, liberar la cámara
}

ipcMain.handle('gimbal-status', () => gimbalReady);

// ---------- Ver la pantalla del usuario (Fase B) ----------
ipcMain.handle('get-screen-source', async () => {
  try {
    // OJO: thumbnailSize 0x0 rompe el pipeline de captura en algunas versiones de
    // macOS y devuelve lista vacía. Pedimos 1x1 (barato) para obtener un id usable.
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
    if (sources && sources.length) {
      // El orden de getSources() NO coincide siempre con getAllDisplays(): elegir
      // el monitor donde está el cursor por display_id (en macOS coincide con el
      // id de screen). Si no hay match, caer a sources[0].
      let target = null;
      try {
        const pt = screen.getCursorScreenPoint();
        const disp = screen.getDisplayNearestPoint(pt);
        target = sources.find((s) => String(s.display_id) === String(disp.id));
      } catch {}
      const src = target || sources[0];
      if (src && src.id) return src.id;
    }
    // Lista vacía en macOS = falta el permiso de Grabación de pantalla para ESTE
    // binario. Abrimos el panel para que el usuario lo conceda y reinicie.
    if (process.platform === 'darwin') {
      try { shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'); } catch {}
    }
    return null;
  } catch (e) { return null; }
});

// Ocultar/restaurar las ventanas de Enith alrededor de una captura de pantalla,
// para que ella vea lo que hay DETRÁS y no a sí misma (ni un bloque negro).
let _captureRestore = null;
ipcMain.handle('screen-capture-prep', async () => {
  if (_captureRestore) { try { _captureRestore(); } catch {} _captureRestore = null; }
  _captureRestore = hideForCapture();
  await new Promise((r) => setTimeout(r, 70)); // opacity es instantáneo; margen mínimo
  return true;
});
ipcMain.handle('screen-capture-done', () => {
  if (_captureRestore) { try { _captureRestore(); } catch {} _captureRestore = null; }
  return true;
});

// Portapapeles real (para copiar/leer texto, p. ej. un error del usuario).
ipcMain.handle('clipboard-read', () => { try { return clipboard.readText() || ''; } catch { return ''; } });
ipcMain.handle('clipboard-write', (_e, text) => { try { clipboard.writeText(String(text ?? '')); return true; } catch { return false; } });

// Abrir una URL en el navegador REAL por defecto del usuario (Edge, Chrome…).
ipcMain.handle('open-url', (_e, url) => {
  try {
    let u = String(url || '').trim();
    if (!u) return { ok: false, error: 'URL vacía' };
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    shell.openExternal(u);
    return { ok: true, note: 'Abrí ' + u + ' en tu navegador' };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('screen-permission', () => {
  try { return systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; }
});

// ---------- Control REAL del mouse/teclado/apps (Fase C, vía cliclick) ----------
function cliclickPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'control', 'cliclick')
    : path.join(__dirname, '..', 'resources', 'control', 'cliclick');
}
function runCliclick(args) {
  return new Promise((resolve, reject) => {
    try { fs.chmodSync(cliclickPath(), 0o755); } catch {}
    execFile(cliclickPath(), args, (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve((stdout || '').trim()));
  });
}
function accessOk(promptIt) {
  if (process.platform !== 'darwin') return true;
  try { return systemPreferences.isTrustedAccessibilityClient(Boolean(promptIt)); } catch { return false; }
}

// Mueve el cursor de forma HUMANA (interpolado) desde donde está hasta (x,y),
// para que se vea moverse por la pantalla.
async function smoothMoveTo(x, y) {
  let cx = x, cy = y;
  try {
    const p = await runCliclick(['p']);
    const [a, b] = String(p).split(',').map(Number);
    if (!Number.isNaN(a) && !Number.isNaN(b)) { cx = a; cy = b; }
  } catch {}
  const steps = 16;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
  const args = [];
  for (let i = 1; i <= steps; i++) {
    const t = ease(i / steps);
    args.push('m:' + Math.round(cx + (x - cx) * t) + ',' + Math.round(cy + (y - cy) * t), 'w:11');
  }
  await runCliclick(args);
}

// Durante una acción de control REAL, la ventana overlay deja pasar los clics a
// la app de atrás y suelta el foco para que las teclas vayan a esa app. Se
// restaura SIEMPRE al terminar (incluso si falla), así el orbe y los ajustes
// siguen siendo clickeables en reposo. Esto concilia "siempre encima" con
// "controla de verdad lo que está detrás" sin volver muerta la interfaz.
async function withPassthrough(fn) {
  const w = mainWindow;
  if (!w || w.isDestroyed()) return fn();
  try {
    w.setIgnoreMouseEvents(true, { forward: true });
    w.blur();
    return await fn();
  } finally {
    if (!w.isDestroyed()) w.setIgnoreMouseEvents(false);
  }
}

// Trae una app al frente antes de teclear, para garantizar el foco. Opcional.
async function foregroundApp(name) {
  if (!name) return;
  await new Promise((res) => execFile('/usr/bin/open', ['-a', String(name)], () => res()));
  await new Promise((r) => setTimeout(r, 350)); // que termine de venir al frente
}

// Set-of-Marks vía el árbol de Accesibilidad de macOS: lista los elementos
// clicables (botones, campos, enlaces…) de la app FRONTAL con su POSICIÓN EXACTA
// en puntos. Así Enith no "adivina" el pixel: elige un elemento por número.
const AX_JXA = `function run(){
  const se = Application('System Events');
  const procs = se.applicationProcesses.whose({ frontmost: true });
  if (!procs.length) return JSON.stringify({app:'', elements:[]});
  const proc = procs[0];
  const roles = ['AXButton','AXTextField','AXSearchField','AXTextArea','AXLink','AXMenuButton','AXPopUpButton','AXCheckBox','AXRadioButton','AXComboBox','AXTabButton','AXMenuItem'];
  const out = []; let n = 0;
  try {
    const wins = proc.windows();
    for (let wi = 0; wi < wins.length && n < 90; wi++) {
      let els; try { els = wins[wi].entireContents(); } catch(e) { continue; }
      for (let i = 0; i < els.length && n < 90; i++) {
        const el = els[i];
        let role; try { role = el.role(); } catch(e) { continue; }
        if (roles.indexOf(role) === -1) continue;
        let pos, size; try { pos = el.position(); size = el.size(); } catch(e) { continue; }
        if (!pos || !size || size[0] < 5 || size[1] < 5) continue;
        let label = '';
        try { label = el.title(); } catch(e) {}
        if (!label) { try { label = el.description(); } catch(e) {} }
        if (!label) { try { label = el.value(); } catch(e) {} }
        out.push({ n: n, role: role, label: String(label||'').replace(/\\s+/g,' ').slice(0,50),
          x: Math.round(pos[0]), y: Math.round(pos[1]), w: Math.round(size[0]), h: Math.round(size[1]) });
        n++;
      }
    }
  } catch(e) { return JSON.stringify({ app: '', elements: [], error: String(e) }); }
  return JSON.stringify({ app: proc.name(), elements: out });
}`;

function getAxElements() {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', AX_JXA], { timeout: 4500, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve({ app: '', elements: [] });
      try { resolve(JSON.parse(stdout || '{}')); } catch { resolve({ app: '', elements: [] }); }
    });
  });
}

// Clic con "warp y restaurar": guarda dónde tenías TU cursor, va al objetivo,
// hace clic y, en modo independiente (visible===false), regresa tu cursor a su
// sitio para no pelear contigo. En modo visible deja el cursor (humano).
// PUNTERO PROPIO de Enith: el cursor AZUL de Enith viaja al objetivo (visible y
// preciso); el cursor REAL del usuario solo se toca un instante para el clic y se
// DEVUELVE de inmediato a donde estaba, así nunca pelea con tu mouse.
async function clickWithRestore(x, y, opts = {}) {
  showEnithCursor(x, y, { label: opts.label });   // el puntero de Enith llega al objetivo
  await new Promise((r) => setTimeout(r, 200));    // que se vea llegar antes de clicar
  // guardar dónde tiene el usuario SU cursor para devolverlo después
  let orig = null;
  try { const p = await runCliclick(['p']); const [a, b] = String(p).split(',').map(Number); if (!Number.isNaN(a)) orig = { x: a, y: b }; } catch {}
  showEnithCursor(x, y, { label: opts.label, click: true }); // animación de clic
  const verb = opts.doble ? 'dc' : (opts.boton === 'derecho' ? 'rc' : 'c');
  await runCliclick([verb + ':' + x + ',' + y]);   // clic instantáneo en el objetivo (sin arrastrar)
  if (orig) { try { await runCliclick(['m:' + orig.x + ',' + orig.y]); } catch {} } // devolver el cursor del usuario al instante
}

ipcMain.handle('pc-access', () => accessOk(false));
ipcMain.handle('pc-action', async (_e, act) => {
  if (!accessOk(true)) {
    // abre directo el panel por si el diálogo ya no aparece
    try { shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'); } catch {}
    return { ok: false, error: 'Necesito permiso de Accesibilidad. Actívalo en Ajustes del sistema → Privacidad y seguridad → Accesibilidad (activa Enith) y reiníciame.' };
  }
  try {
    if (act.type === 'open') {
      await new Promise((res, rej) => execFile('/usr/bin/open', ['-a', String(act.app || '')], (e) => e ? rej(e) : res()));
      return { ok: true, note: 'Abrí ' + act.app };
    }
    if (act.type === 'quit') {
      // Cerrar DE VERDAD (quit), no minimizar/ocultar: la app se cierra y, si
      // estaba reproduciendo música/video, se detiene. Con timeout: si se cuelga
      // (p. ej. diálogo "¿guardar cambios?"), avisamos para que Enith pregunte.
      const name = String(act.app || '').replace(/"/g, '');
      if (!name) return { ok: false, error: '¿Qué app cierro?' };
      const done = await new Promise((res) => {
        execFile('/usr/bin/osascript', ['-e', `tell application "${name}" to quit`], { timeout: 2500 }, (e) => res(!e));
      });
      if (done) return { ok: true, note: 'Cerré ' + name };
      return { ok: false, error: 'No pude cerrar "' + name + '" del todo (quizá tiene cambios sin guardar o pide confirmación). Pregúntale al usuario si guardar/descartar.' };
    }
    if (act.type === 'minimize') {
      return withPassthrough(async () => {
        await foregroundApp(act.app);
        await runCliclick(['kd:cmd', 'w:25', 'kp:m', 'w:25', 'ku:cmd']); // cmd+M minimiza al Dock
        return { ok: true, note: 'Minimicé ' + (act.app || 'la ventana') };
      });
    }
    if (act.type === 'type') {
      return withPassthrough(async () => {
        await foregroundApp(act.app);
        await runCliclick(['w:40', 't:' + String(act.text || '')]);
        return { ok: true, note: 'Escribí: ' + String(act.text || '').slice(0, 40) };
      });
    }
    if (act.type === 'key') {
      return withPassthrough(async () => {
        await foregroundApp(act.app);
        const mods = (Array.isArray(act.mods) ? act.mods : String(act.mods || '').split(/[,+ ]/)).map((m) => m && m.trim()).filter(Boolean);
        const args = [];
        if (mods.length) args.push('kd:' + mods.join(','));
        args.push('w:25', 'kp:' + String(act.key || 'return'));
        if (mods.length) args.push('w:25', 'ku:' + mods.join(','));
        await runCliclick(args);
        return { ok: true, note: (mods.length ? mods.join('+') + '+' : '') + (act.key || 'return') };
      });
    }
    if (act.type === 'ax_elements') {
      // Elementos clicables de la app frontal (Set-of-Marks). Coords en PUNTOS.
      const disp = screen.getPrimaryDisplay();
      const ax = await getAxElements();
      return { ok: true, app: ax.app || '', elements: ax.elements || [], screen: { w: disp.bounds.width, h: disp.bounds.height } };
    }
    if (act.type === 'click_pt') {
      // Clic en una coordenada en PUNTOS exacta (del árbol de accesibilidad).
      return withPassthrough(async () => {
        const x = Math.round(Number(act.x)), y = Math.round(Number(act.y));
        await clickWithRestore(x, y, { visible: act.visible, doble: act.doble, boton: act.boton, label: act.label });
        return { ok: true, note: 'Clic en (' + x + ',' + y + ')' };
      });
    }
    if (act.type === 'move' || act.type === 'click') {
      return withPassthrough(async () => {
        const disp = screen.getPrimaryDisplay();
        const { x: ox, y: oy, width: pw, height: ph } = disp.bounds;        // POINTS (lo que espera cliclick)
        // capW/capH vienen de ver_pantalla en PÍXELES; si faltan, deducir por scaleFactor.
        const capW = act.capW || Math.round(pw * disp.scaleFactor);
        const capH = act.capH || Math.round(ph * disp.scaleFactor);
        const x = Math.max(ox, Math.min(ox + pw - 1, Math.round(ox + Number(act.px) * (pw / capW))));
        const y = Math.max(oy, Math.min(oy + ph - 1, Math.round(oy + Number(act.py) * (ph / capH))));
        if (act.type === 'move') {
          showEnithCursor(x, y);
          await runCliclick(['m:' + x + ',' + y]);
          return { ok: true, note: 'Moví el puntero a (' + x + ',' + y + ')' };
        }
        await clickWithRestore(x, y, { visible: act.visible, doble: act.doble, boton: act.boton });
        return { ok: true, note: 'Clic en (' + x + ',' + y + ')' };
      });
    }
    return { ok: false, error: 'acción desconocida' };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---------- Auto-arranque ----------
function applyAutoLaunchFromConfig(cfg) {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    app.setLoginItemSettings({ openAtLogin: Boolean(cfg.autoLaunch), openAsHidden: Boolean(cfg.startHidden) });
  }
}

// ---------- IPC ----------
ipcMain.handle('get-auto-launch', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('set-auto-launch', (_e, enabled) => {
  app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
  try { configStore?.set({ autoLaunch: !!enabled }); } catch {}
  return app.getLoginItemSettings().openAtLogin;
});

// Mantener viva la app cuando se cierran todas las ventanas (vive en la bandeja).
app.on('window-all-closed', () => { /* no salir: app de bandeja */ });
app.on('before-quit', () => { app.isQuitting = true; stopGimbalDaemon(); try { cursorWin?.destroy(); } catch {} });
app.on('will-quit', () => stopGimbalDaemon());
process.on('exit', () => { try { killStrayGimbalDaemons(); } catch {} });

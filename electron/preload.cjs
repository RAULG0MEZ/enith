// preload.cjs — Puente seguro entre la ventana (renderer) y el proceso principal.
// Expone una API mínima en window.api con contextIsolation activado.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Auto-arranque al encender la computadora.
  getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('set-auto-launch', enabled),

  // Comandos desde la bandeja de menús (Despertar/Dormir, Ajustes).
  onTrayCommand: (cb) => ipcRenderer.on('tray-command', (_e, cmd) => cb(cmd)),

  // Puente del gimbal (arrancado por la app): aviso de cuándo está listo.
  onGimbalReady: (cb) => ipcRenderer.on('gimbal-ready', (_e, ready) => cb(ready)),
  getGimbalStatus: () => ipcRenderer.invoke('gimbal-status'),

  // Ver la pantalla del usuario.
  getScreenSource: () => ipcRenderer.invoke('get-screen-source'),
  screenPermission: () => ipcRenderer.invoke('screen-permission'),
  // Ocultar/restaurar las ventanas de Enith alrededor de la captura (que vea lo de atrás).
  prepCapture: () => ipcRenderer.invoke('screen-capture-prep'),
  doneCapture: () => ipcRenderer.invoke('screen-capture-done'),

  // Control real del mouse/teclado/apps.
  pcAccess: () => ipcRenderer.invoke('pc-access'),
  pcAction: (act) => ipcRenderer.invoke('pc-action', act),

  // Portapapeles real y abrir URL en el navegador del usuario.
  clipboardRead: () => ipcRenderer.invoke('clipboard-read'),
  clipboardWrite: (text) => ipcRenderer.invoke('clipboard-write', text),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),

  isDesktop: true,
});

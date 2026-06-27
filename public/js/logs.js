// logs.js — Búfer de diagnóstico de Enith (consola + errores + conversación).
// Captura console.*, los errores globales y los eventos de la app (toast,
// subtítulos, transcripción, tool_call, errores del servidor) en un anillo
// copiable, y los muestra en un panel con botón "Copiar" para pegarlos al
// depurar. Solo en memoria (se reinicia al recargar).

const MAX = 600;

export class Logs {
  constructor() {
    this.buf = [];
    this.open = false;
    this.listEl = null;
    this._hookConsole();
    this._hookGlobals();
  }

  // Registra una entrada y, si el panel está abierto, la pinta.
  log(level, src, ...parts) {
    const msg = parts.map((p) => {
      if (typeof p === 'string') return p;
      try { return JSON.stringify(p); } catch { return String(p); }
    }).join(' ');
    const e = { t: new Date(), level, src, msg };
    this.buf.push(e);
    if (this.buf.length > MAX) this.buf.shift();
    if (this.open) this._append(e);
  }

  _hookConsole() {
    ['log', 'info', 'warn', 'error'].forEach((lvl) => {
      const orig = console[lvl].bind(console);
      console[lvl] = (...args) => { try { this.log(lvl === 'log' ? 'info' : lvl, 'console', ...args); } catch {} orig(...args); };
    });
  }

  _hookGlobals() {
    window.addEventListener('error', (ev) => {
      this.log('error', 'window', (ev.message || 'error') + (ev.filename ? ` @ ${ev.filename}:${ev.lineno}` : ''));
    });
    window.addEventListener('unhandledrejection', (ev) => {
      const r = ev.reason;
      this.log('error', 'promise', (r && (r.message || r.stack)) || String(r));
    });
  }

  bind(listEl) { this.listEl = listEl; }

  setOpen(open) {
    this.open = open;
    if (open && this.listEl) {
      this.listEl.innerHTML = '';
      this.buf.forEach((e) => this._append(e));
    }
  }

  _append(e) {
    if (!this.listEl) return;
    const row = document.createElement('div');
    row.className = 'log-row log-' + e.level;
    row.textContent = `${this._ts(e.t)} [${e.src}] ${e.msg}`;
    this.listEl.appendChild(row);
    this.listEl.scrollTop = this.listEl.scrollHeight; // autoscroll al final
  }

  _ts(d) {
    return d.toLocaleTimeString('es', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }

  // Texto plano para el portapapeles.
  asText() {
    if (!this.buf.length) return '(sin registros aún)';
    return this.buf.map((e) => `${this._ts(e.t)} [${e.level}/${e.src}] ${e.msg}`).join('\n');
  }

  clear() {
    this.buf = [];
    if (this.listEl) this.listEl.innerHTML = '';
  }
}

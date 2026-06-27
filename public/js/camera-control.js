// camera-control.js — Control + VIDA PROPIA de la cámara (Insta360 Link).
//
//   ZOOM:    vía la PTZ API del navegador (funciona en el Link en macOS).
//   PAN/TILT (girar/inclinar el gimbal): en macOS no se expone al navegador; se
//            usa un puente local en ws://127.0.0.1:9000 (app Insta360 Link
//            Controller o un daemon compatible). En Linux, pan/tilt nativos.
//
//   AUTONOMÍA ("ser vivo"): un bucle orgánico mueve la cámara sola para mirar su
//   entorno — paneos/inclinaciones suaves, enfoques con zoom, pausas con tiempos
//   aleatorios. Se pone "atenta" (mira al usuario) cuando le hablan y "curiosa"
//   (explora) cuando hay calma.

export class CameraControl {
  constructor({ onBridgeChange, onActivity } = {}) {
    this.onBridgeChange = onBridgeChange || (() => {});
    this.onActivity = onActivity || (() => {}); // (note) -> para mostrar lo que hace
    this.track = null;
    this.caps = {};
    this.gimbal = null;
    this.gimbalUp = false;
    this.bridgeEnabled = false;   // el puente :9000 solo se usa si el usuario lo activa
    this.stopTimer = null;
    this.bridgeRetry = null;

    // autonomía / rastreo de rostro
    this.lifeOn = false;
    this.lifeIntensity = 0.5;
    this.mood = 'explore';
    this.estPan = 0;
    this.estTilt = 0;
    this.estZoom = 100;      // zoom del gimbal (100..400) para el comando absoluto

    // seguimiento de rostro (control proporcional + auto-corrección de sentido)
    this._faceSeenAt = 0;
    this._overrideUntil = 0; // mientras esté en el futuro, no rastrea (mandó un comando por voz)
    this._moving = false;
    this._movingPan = false;
    this._movingTilt = false;
    this._panSign = 1;       // sentido del motor; se auto-corrige si va al revés
    this._tiltSign = 1;
    this._lastAdx = 0;
    this._lastAdy = 0;
    this._growPan = 0;
    this._growTilt = 0;
    this._panCool = 0;       // enfriamiento tras voltear el sentido (evita oscilar)
    this._tiltCool = 0;
    this._settledPan = { s: false }; // histéresis: una vez centrada, se queda fija
    this._settledTilt = { s: false };
    this._smX = null;        // centro de la cara suavizado (quita el temblor del detector)
    this._smY = null;
    this._everSeen = false;  // ¿ya encontró una cara alguna vez en esta sesión?
    // búsqueda (barrido continuo a tope hasta encontrar una cara)
    this._searchOn = false;
    this._searchTimer = null;
    this._searchPhase = 0;
  }

  setTrack(track) {
    this.track = track || null;
    this.caps = {};
    if (this.track?.getCapabilities) {
      try { this.caps = this.track.getCapabilities() || {}; } catch { this.caps = {}; }
    }
    if (this.track && this.bridgeEnabled) this._connectGimbal();
    else this._dropGimbal();
  }

  // Activa/desactiva el puente del gimbal (giro físico). Apagado por defecto:
  // así no intenta conectar a :9000 ni genera errores si el puente no existe.
  setBridgeEnabled(on) {
    this.bridgeEnabled = Boolean(on);
    if (this.bridgeEnabled && this.track) this._connectGimbal();
    else this._dropGimbal();
  }

  hasZoom() { return Boolean(this.caps && this.caps.zoom); }
  hasNativePan() { return Boolean(this.caps && this.caps.pan); }
  hasNativeTilt() { return Boolean(this.caps && this.caps.tilt); }
  bridgeConnected() { return this.gimbalUp; }
  canPan() { return this.hasNativePan() || this.gimbalUp; }
  canTilt() { return this.hasNativeTilt() || this.gimbalUp; }

  capabilities() {
    return { zoom: this.hasZoom(), pan: this.canPan(), tilt: this.canTilt(), gimbal: this.gimbalUp };
  }

  // ---------- Puente del gimbal (ws://127.0.0.1:9000) ----------
  _connectGimbal() {
    if (!this.bridgeEnabled || !this.track) return;
    if (this.gimbal && (this.gimbal.readyState === 0 || this.gimbal.readyState === 1)) return;
    try {
      this.gimbal = new WebSocket('ws://127.0.0.1:9000');
      this.gimbal.onopen = () => { this.gimbalUp = true; this.onBridgeChange(true); };
      this.gimbal.onclose = () => { this.gimbalUp = false; this.onBridgeChange(false); this._retryGimbal(); };
      this.gimbal.onerror = () => { this.gimbalUp = false; };
    } catch { this.gimbal = null; this._retryGimbal(); }
  }
  _retryGimbal() {
    clearTimeout(this.bridgeRetry);
    if (!this.bridgeEnabled || !this.track) return;
    this.bridgeRetry = setTimeout(() => this._connectGimbal(), 15000); // reintento espaciado
  }
  _dropGimbal() {
    clearTimeout(this.bridgeRetry);
    this._cancelSearch();
    try { this.gimbal?.close(); } catch {}
    this.gimbal = null; this.gimbalUp = false;
    this._moving = this._movingPan = this._movingTilt = false;
  }
  _gimbalSend(obj) {
    if (this.gimbalUp && this.gimbal?.readyState === 1) { try { this.gimbal.send(JSON.stringify(obj)); return true; } catch {} }
    return false;
  }

  // ---------- Acciones ----------
  async execute(accion, cantidad = 5) {
    // un comando explícito (voz/botón) tiene prioridad sobre el rastreo un rato
    this.commandOverride();
    const amt = Math.max(1, Math.min(10, Number(cantidad) || 5));
    switch (accion) {
      case 'acercar':   return this._zoom(+1, amt);
      case 'alejar':    return this._zoom(-1, amt);
      case 'derecha':   return this._pan(+1, amt);
      case 'izquierda': return this._pan(-1, amt);
      case 'arriba':    return this._tilt(+1, amt);
      case 'abajo':     return this._tilt(-1, amt);
      case 'centrar':   return this._center();
      case 'explorar':  return this._explore();
      case 'seguirme':  this._overrideUntil = 0; this._cancelSearch(); return { ok: true, note: 'Te sigo.' };
      default:          return { ok: false, note: 'No reconocí esa acción.' };
    }
  }

  async _zoom(dir, amt) {
    if (this.hasZoom() && this.track) {
      const c = this.caps.zoom;
      const cur = this.track.getSettings().zoom ?? c.min;
      let next = cur + dir * (amt / 10) * (c.max - c.min);
      next = Math.max(c.min, Math.min(c.max, next));
      if (c.step) next = Math.round(next / c.step) * c.step;
      try { await this.track.applyConstraints({ advanced: [{ zoom: next }] }); return { ok: true, note: `Zoom ${(next / c.min).toFixed(1)}x` }; }
      catch (e) { return { ok: false, note: 'No pude hacer zoom (' + e.name + ').' }; }
    }
    if (this.gimbalUp) {
      this.estZoom = Math.max(100, Math.min(400, this.estZoom + dir * amt * 30));
      this._gimbalSend({ cmd: 'zoom', value: Math.round(this.estZoom) });
      return { ok: true, note: dir > 0 ? 'Acercando.' : 'Alejando.' };
    }
    return { ok: false, note: 'Por ahora no puedo acercar ni alejar.' };
  }

  async _pan(dir, amt) {
    if (this.hasNativePan()) { this.estPan += dir * amt * 2.5; return this._native('pan', dir, amt); }
    if (this.gimbalUp) {
      // dir>0 = "derecha"; el motor del Link va invertido, por eso 255 para derecha.
      // Velocidad alta y duración generosa: movimientos decididos, no pasitos.
      this._gimbalSend({ cmd: 'pan_tilt', pan_dir: dir > 0 ? 255 : 1, pan_speed: Math.round(Math.min(28, 9 + amt * 2.4)), tilt_dir: 0, tilt_speed: 0 });
      this._stopAfter(260 + amt * 130);
      this.estPan += dir * amt * 2.5;
      return { ok: true, note: dir > 0 ? 'Girando a la derecha.' : 'Girando a la izquierda.' };
    }
    return { ok: false, note: 'Por ahora solo puedo acercar y alejar; el giro físico de la cámara no está disponible.' };
  }

  async _tilt(dir, amt) {
    if (this.hasNativeTilt()) { this.estTilt += dir * amt * 2.5; return this._native('tilt', dir, amt); }
    if (this.gimbalUp) {
      // dir>0 = "arriba"; invertido en el motor del Link, por eso 255 para arriba.
      this._gimbalSend({ cmd: 'pan_tilt', pan_dir: 0, pan_speed: 0, tilt_dir: dir > 0 ? 255 : 1, tilt_speed: Math.round(Math.min(28, 9 + amt * 2.4)) });
      this._stopAfter(260 + amt * 130);
      this.estTilt += dir * amt * 2.5;
      return { ok: true, note: dir > 0 ? 'Mirando hacia arriba.' : 'Mirando hacia abajo.' };
    }
    return { ok: false, note: 'Por ahora solo puedo acercar y alejar; el giro físico de la cámara no está disponible.' };
  }

  async _native(axis, dir, amt) {
    const c = this.caps[axis];
    if (!c || !this.track) return { ok: false, note: 'Sin control nativo.' };
    const cur = this.track.getSettings()[axis] ?? 0;
    let next = cur + dir * (amt / 10) * (c.max - c.min) * 0.25;
    next = Math.max(c.min, Math.min(c.max, next));
    if (c.step) next = Math.round(next / c.step) * c.step;
    try { await this.track.applyConstraints({ advanced: [{ [axis]: next }] }); return { ok: true, note: 'Listo.' }; }
    catch (e) { return { ok: false, note: e.name }; }
  }

  _stopAfter(ms) {
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this._gimbalSend({ cmd: 'stop' }), ms);
  }

  async _center() {
    let did = false;
    if (this.hasNativePan() || this.hasNativeTilt()) { try { await this.track.applyConstraints({ advanced: [{ pan: 0, tilt: 0 }] }); did = true; } catch {} }
    if (this.gimbalUp) { this._gimbalSend({ cmd: 'center' }); did = true; }
    if (this.hasZoom()) { try { await this.track.applyConstraints({ advanced: [{ zoom: this.caps.zoom.min }] }); did = true; } catch {} }
    this.estPan = 0; this.estTilt = 0; this.estZoom = 100;
    return { ok: did, note: did ? 'Cámara centrada.' : 'Listo.' };
  }

  // "Mirar alrededor": una pequeña secuencia de exploración.
  async _explore() {
    const seq = [['izquierda', 5], ['arriba', 3], ['derecha', 6], ['abajo', 3], ['izquierda', 3]];
    for (const [a, n] of seq) { await this.execute(a, n); await wait(450); }
    return { ok: this.canPan() || this.hasZoom(), note: 'Mirando alrededor.' };
  }

  // ---------- AUTONOMÍA: buscar y seguir el rostro ----------
  // Al cargar la cámara, si no te ve, hace un BARRIDO CONTINUO y rápido (a tope
  // izq/der + arriba/abajo) hasta encontrarte. En cuanto te detecta, SE FIJA en ti
  // y te centra con movimiento continuo y proporcional (rápido lejos, frena al
  // centrar). Si va al revés, se auto-corrige el sentido. Un comando por voz tiene
  // prioridad unos segundos y luego vuelve a seguirte.
  startLife() { this.lifeOn = true; }
  stopLife() {
    this.lifeOn = false;
    this._cancelSearch();
    this._haltMotion();
  }
  setIntensity(v) { this.lifeIntensity = clamp01(v); }
  setMood(mood) { this.mood = mood; }

  commandOverride(ms = 4500) { this._overrideUntil = now() + ms; this._cancelSearch(); }

  _haltMotion() {
    if (this._moving) { this._gimbalSend({ cmd: 'stop' }); }
    this._moving = this._movingPan = this._movingTilt = false;
  }

  // Llamado por el rastreador en cada detección de cara. cx,cy en [0,1].
  trackFace(cx, cy) {
    if (!this.lifeOn || !this.gimbalUp) return;
    if (now() < this._overrideUntil) return;
    this._cancelSearch();                 // te encontró: deja de buscar y se fija
    this._faceSeenAt = now();
    this._everSeen = true;

    // suaviza el centro detectado (BlazeFace tiembla unos % por fotograma)
    this._smX = (this._smX == null) ? cx : this._smX + 0.4 * (cx - this._smX);
    this._smY = (this._smY == null) ? cy : this._smY + 0.4 * (cy - this._smY);
    const dx = this._smX - 0.5, dy = this._smY - 0.5;   // error -0.5..0.5
    const adx = Math.abs(dx), ady = Math.abs(dy);

    // Auto-corrección de sentido: si mientras movíamos el error CRECIÓ dos veces
    // seguidas (vamos al revés), invertimos el sentido de ese eje.
    if (this._panCool > 0) this._panCool--;     // tras voltear, dale tiempo a corregir
    if (this._tiltCool > 0) this._tiltCool--;
    if (this._movingPan && this._panCool === 0 && adx > this._lastAdx + 0.02) {
      const need = adx > 0.25 ? 1 : 2;   // si vas muy lejos y crece, voltea ya
      if (++this._growPan >= need && adx > 0.12) { this._panSign *= -1; this._growPan = 0; this._panCool = 5; }
    } else if (this._panCool === 0) this._growPan = 0;
    if (this._movingTilt && this._tiltCool === 0 && ady > this._lastAdy + 0.02) {
      const need = ady > 0.25 ? 1 : 2;
      if (++this._growTilt >= need && ady > 0.12) { this._tiltSign *= -1; this._growTilt = 0; this._tiltCool = 5; }
    } else if (this._tiltCool === 0) this._growTilt = 0;
    this._lastAdx = adx; this._lastAdy = ady;

    // histéresis: si ya está centrada (settled) NO se mueve hasta que te alejes
    // bastante (FT.exit); si no, se mueve hasta llegar al centro (FT.enter) y se fija.
    const panSpeed = this._axisSpeed(adx, this._settledPan);
    const tiltSpeed = this._axisSpeed(ady, this._settledTilt);
    this._movingPan = panSpeed > 0;
    this._movingTilt = tiltSpeed > 0;

    if (!panSpeed && !tiltSpeed) { this._haltMotion(); return; } // centrado: se queda quieta
    this._moving = true;
    const panPhys = (dx >= 0 ? 1 : -1) * this._panSign;
    const tiltPhys = (dy >= 0 ? 1 : -1) * this._tiltSign;
    this._gimbalSend({
      cmd: 'pan_tilt',
      pan_dir: panSpeed ? (panPhys > 0 ? 255 : 1) : 0,
      pan_speed: Math.round(panSpeed),
      tilt_dir: tiltSpeed ? (tiltPhys > 0 ? 255 : 1) : 0,
      tilt_speed: Math.round(tiltSpeed),
    });
  }

  // Velocidad de un eje con histéresis: 0 si ya está centrado (y se queda fijo
  // hasta que el error supere FT.exit); si no, proporcional al error.
  _axisSpeed(a, st) {
    if (st.s) { if (a > FT.exit) st.s = false; else return 0; }
    if (a <= FT.enter) { st.s = true; return 0; }
    return clamp(a * FT.gain, FT.minSpeed, FT.maxSpeed);
  }

  // Llamado cuando NO hay cara en el cuadro.
  faceLost() {
    if (!this.lifeOn) return;
    if (this._moving && now() - this._faceSeenAt > FT.lostMs) this._haltMotion(); // watchdog
    // al arrancar (nunca vista) busca pronto; ya estando fija, espera más para no buscar de más.
    const delay = this._everSeen ? 4000 : 1200;
    if (this.gimbalUp && !this._searchOn && now() - this._faceSeenAt > delay && now() >= this._overrideUntil) {
      this._startSearch();
    }
  }

  // Barrido CONTINUO y rápido para encontrarte (no en pasitos).
  _startSearch() {
    if (this._searchOn || !this.lifeOn || !this.gimbalUp) return;
    this._searchOn = true;
    this._searchPhase = -1;
    this._smX = this._smY = null;
    this._settledPan.s = this._settledTilt.s = false;
    this._sweep();
    this._searchTimer = setInterval(() => this._sweep(), 1700);
  }
  _sweep() {
    if (!this._searchOn || !this.lifeOn) return;
    if (now() < this._overrideUntil) return;
    if (now() - this._faceSeenAt < 900) { this._cancelSearch(); return; } // ya apareció
    this._searchPhase = (this._searchPhase + 1) % 4;
    const panDir = (this._searchPhase % 2 === 0) ? 255 : 1; // der, izq, der, izq
    let tiltDir = 0, tiltSpeed = 0;
    if (this._searchPhase === 1) { tiltDir = 255; tiltSpeed = 18; } // sube
    if (this._searchPhase === 3) { tiltDir = 1; tiltSpeed = 18; }   // baja
    // velocidad MÁXIMA, sin _stopAfter: movimiento continuo hasta el próximo barrido.
    this._gimbalSend({ cmd: 'pan_tilt', pan_dir: panDir, pan_speed: FT.searchSpeed, tilt_dir: tiltDir, tilt_speed: tiltSpeed });
  }
  _cancelSearch() {
    if (this._searchTimer) { clearInterval(this._searchTimer); this._searchTimer = null; }
    if (this._searchOn) { this._searchOn = false; this._haltMotion(); }
  }
}

// Parámetros del seguimiento (servovisión proporcional).
// enter = se considera centrada (se fija); exit = qué tanto te tienes que mover
// para que vuelva a seguirte. El hueco entre ambos evita el temblor.
const FT = { gain: 70, minSpeed: 8, maxSpeed: 22, enter: 0.07, exit: 0.16, lostMs: 500, searchSpeed: 22 };
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function clamp01(v) { return Math.max(0, Math.min(1, v)); }
function now() { return (typeof performance !== 'undefined' ? performance.now() : Date.now()); }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

// wakeword.js — Escucha siempre activa (como Alexa) con openWakeWord, corriendo
// 100% en el dispositivo con onnxruntime-web (WASM). Gratis, sin cuenta ni clave.
//
// Pipeline (verificado contra openWakeWord v0.5.1):
//   mic 16 kHz int16 → melspectrogram.onnx → (x/10 + 2) → embedding_model.onnx
//   → ventana de 16 embeddings → modelo de palabra → score 0..1 → si ≥ umbral: ¡despierta!
//
// Requiere onnxruntime-web cargado como global `window.ort` (script en index.html)
// y reutiliza js/pcm-worklet.js para obtener PCM 16 kHz del micrófono.

const VENDOR = 'vendor/openwakeword';
const MODEL_FILES = {
  hey_jarvis: `${VENDOR}/hey_jarvis_v0.1.onnx`,
  alexa: `${VENDOR}/alexa_v0.1.onnx`,
  hey_mycroft: `${VENDOR}/hey_mycroft_v0.1.onnx`,
};

const STEP = 1280;        // muestras por paso (80 ms)
const CONTEXT = 480;      // contexto izquierdo (3 hops) → entrada melspec = 1760
const MEL_WIN = 76;       // frames de mel por embedding
const EMB_WIN = 16;       // embeddings por predicción
const N_MELS = 32;
const EMB_DIM = 96;
const DEBOUNCE_MS = 1500;

export class WakeWord {
  constructor({ onWake, onError, onStatus } = {}) {
    this.onWake = onWake || (() => {});
    this.onError = onError || (() => {});
    this.onStatus = onStatus || (() => {});
    this.cfg = null;
    this.running = false;
    this.starting = false;
    this._gen = 0;            // token de generación para cancelar arranques en vuelo

    // sesiones ONNX (melspec y embedding se reutilizan entre modelos)
    this.melSess = null;
    this.embSess = null;
    this.wakeSess = null;
    this.wakeKey = null;

    // audio
    this.ctx = null;
    this.stream = null;
    this.node = null;

    // buffers del pipeline
    this.raw = [];          // muestras crudas (int16 como float)
    this.head = 0;          // muestras ya consumidas hacia el melspectrograma
    this.melFrames = [];    // [Float32Array(32)]
    this.embs = [];         // [Float32Array(96)]
    this.lastFire = 0;
    this.busy = false;
  }

  available() { return Boolean(window.ort); }

  async load() {
    const r = await fetch('api/wakeword');
    if (!r.ok) throw new Error('No pude leer la config de la palabra de activación.');
    this.cfg = await r.json();
    return this.cfg;
  }

  isConfigured() {
    if (!this.cfg || !this.cfg.enabled) return false;
    return Boolean(this._wakeSource());
  }

  _wakeSource() {
    if (this.cfg.model === 'custom') {
      return this.cfg.customModel?.base64 ? { custom: this.cfg.customModel } : null;
    }
    return MODEL_FILES[this.cfg.model] ? { url: MODEL_FILES[this.cfg.model], key: this.cfg.model } : null;
  }

  async _ensureModels() {
    if (!this.available()) throw new Error('onnxruntime-web no cargó.');
    const ort = window.ort;
    // Ruta ABSOLUTA: ORT carga el .mjs vía import() dinámico y una ruta relativa
    // se trata como "bare specifier" y falla.
    ort.env.wasm.wasmPaths = new URL('vendor/ort/', document.baseURI).href;
    ort.env.wasm.numThreads = 1;     // un hilo: sin SharedArrayBuffer ni headers COOP/COEP
    ort.env.logLevel = 'error';

    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    if (!this.melSess) this.melSess = await ort.InferenceSession.create(`${VENDOR}/melspectrogram.onnx`, opts);
    if (!this.embSess) this.embSess = await ort.InferenceSession.create(`${VENDOR}/embedding_model.onnx`, opts);

    const src = this._wakeSource();
    const key = src.custom ? ('custom:' + src.custom.name) : src.key;
    if (this.wakeKey !== key) {
      let model;
      if (src.custom) {
        const bin = atob(src.custom.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        model = bytes;
      } else {
        model = src.url;
      }
      this.wakeSess = await ort.InferenceSession.create(model, opts);
      this.wakeKey = key;
    }
  }

  async start() {
    if (this.running || this.starting) return;
    this.starting = true;
    try {
      if (!this.cfg) await this.load();
      if (!this.isConfigured()) { this.onStatus('sin-modelo'); return; }
      await this._ensureModels();
      const ok = await this._startMic();
      if (!ok) return;             // arranque cancelado por un stop() concurrente
      this.running = true;
      this.onStatus('escuchando');
    } catch (e) {
      this.onError(e?.message || String(e));
      await this.stop();
    } finally {
      this.starting = false;
    }
  }

  // Arranca el micrófono usando variables LOCALES y un "token de generación":
  // si entra un stop() (o un nuevo start()) mientras esperamos getUserMedia o el
  // worklet, abortamos limpio en vez de tocar this.ctx ya anulado. Esto evita el
  // error "Cannot read properties of null (reading 'createMediaStreamSource')".
  async _startMic() {
    const gen = ++this._gen;
    const cancelled = () => gen !== this._gen;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    if (cancelled()) { try { stream.getTracks().forEach((t) => t.stop()); } catch {} return false; }

    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    // El contexto puede crearse "suspended" si no hubo gesto del usuario;
    // hay que reanudarlo o el worklet del micrófono no procesa nada.
    try { if (ctx.state === 'suspended') await ctx.resume(); } catch {}
    if (cancelled()) { try { ctx.close(); } catch {} try { stream.getTracks().forEach((t) => t.stop()); } catch {} return false; }

    await ctx.audioWorklet.addModule('js/pcm-worklet.js');
    if (cancelled()) { try { ctx.close(); } catch {} try { stream.getTracks().forEach((t) => t.stop()); } catch {} return false; }

    const srcNode = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-downsampler');
    node.port.onmessage = (e) => this._onPcm(e.data.pcm);
    srcNode.connect(node);

    // Solo ahora publicamos el estado (ya no hay await que pueda cruzarse).
    this.stream = stream;
    this.ctx = ctx;
    this.node = node;
    this._resumeOnGesture();
    // buffers: arrancamos con CONTEXT muestras (ceros) de contexto para alinear.
    this.raw = new Array(CONTEXT).fill(0);
    this.head = CONTEXT;
    this.melFrames = [];
    this.embs = [];
    return true;
  }

  // Respaldo para navegador: si el contexto quedó suspendido, reanudarlo al
  // primer gesto del usuario.
  _resumeOnGesture() {
    if (!this.ctx || this.ctx.state === 'running') return;
    const resume = () => { try { this.ctx?.resume(); } catch {} };
    ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, resume, { once: true }));
  }

  _onPcm(arrayBuffer) {
    const pcm = new Int16Array(arrayBuffer);
    for (let i = 0; i < pcm.length; i++) this.raw.push(pcm[i]); // int16 como valor (NO /32768)
    this._drain();
  }

  async _drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      // procesa en saltos FIJOS de 1280 muestras (80 ms); head = ya consumidas.
      while (this.running && this.raw.length - this.head >= STEP) {
        await this._step(this.head);
        this.head += STEP;
        if (this.head > 6400) {           // recorta lo consumido, deja CONTEXT de margen
          const drop = this.head - CONTEXT;
          this.raw.splice(0, drop);
          this.head -= drop;
        }
      }
    } catch (e) { this.onError(e?.message || String(e)); }
    finally { this.busy = false; }
  }

  async _step(head) {
    const ort = window.ort;
    // 1) melspectrograma de [head-480, head+1280) = 1760 muestras → 8 frames × 32
    const win = this.raw.slice(head - CONTEXT, head + STEP);
    const melIn = new ort.Tensor('float32', Float32Array.from(win), [1, win.length]);
    const melOut = await this.melSess.run({ [this.melSess.inputNames[0]]: melIn });
    const md = melOut[this.melSess.outputNames[0]];
    const frames = md.dims[md.dims.length - 2];   // 8
    const data = md.data;
    for (let f = 0; f < frames; f++) {
      const frame = new Float32Array(N_MELS);
      for (let m = 0; m < N_MELS; m++) frame[m] = data[f * N_MELS + m] / 10 + 2; // normalización
      this.melFrames.push(frame);
    }
    if (this.melFrames.length > 200) this.melFrames.splice(0, this.melFrames.length - 200);
    if (this.melFrames.length < MEL_WIN) return;

    // 2) embedding de los últimos 76 frames → 96
    const embFlat = new Float32Array(MEL_WIN * N_MELS);
    const base = this.melFrames.length - MEL_WIN;
    for (let i = 0; i < MEL_WIN; i++) embFlat.set(this.melFrames[base + i], i * N_MELS);
    const embIn = new ort.Tensor('float32', embFlat, [1, MEL_WIN, N_MELS, 1]);
    const embOut = await this.embSess.run({ [this.embSess.inputNames[0]]: embIn });
    const emb = Float32Array.from(embOut[this.embSess.outputNames[0]].data); // 96
    this.embs.push(emb);
    if (this.embs.length > 120) this.embs.splice(0, this.embs.length - 120);
    if (this.embs.length < EMB_WIN) return;

    // 3) modelo de palabra sobre los últimos 16 embeddings → score
    const wkFlat = new Float32Array(EMB_WIN * EMB_DIM);
    const b2 = this.embs.length - EMB_WIN;
    for (let i = 0; i < EMB_WIN; i++) wkFlat.set(this.embs[b2 + i], i * EMB_DIM);
    const wkIn = new ort.Tensor('float32', wkFlat, [1, EMB_WIN, EMB_DIM]);
    const wkOut = await this.wakeSess.run({ [this.wakeSess.inputNames[0]]: wkIn });
    const score = wkOut[this.wakeSess.outputNames[0]].data[0];

    const threshold = typeof this.cfg.threshold === 'number' ? this.cfg.threshold : 0.5;
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (score >= threshold && now - this.lastFire > DEBOUNCE_MS) {
      this.lastFire = now;
      this.onWake('wake', score);
    }
  }

  async stop() {
    this._gen++;            // cancela cualquier _startMic() en vuelo
    this.running = false;
    this.starting = false;
    try { this.node?.disconnect(); } catch {}
    try { this.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { if (this.ctx && this.ctx.state !== 'closed') await this.ctx.close(); } catch {}
    this.node = null; this.stream = null; this.ctx = null;
    this.raw = []; this.head = 0; this.melFrames = []; this.embs = [];
    this.onStatus('detenido');
  }

  async reload() {
    const wasRunning = this.running;
    await this.stop();
    await this.load();
    if (wasRunning || this.isConfigured()) await this.start();
  }
}

// audio.js — Motor de audio del navegador.
//  - Captura el micrófono y lo entrega como PCM 16 kHz (vía pcm-worklet.js).
//  - Reproduce el audio que devuelve Gemini (PCM 24 kHz) en cola, con baja latencia.
//  - Permite "interrumpir": vaciar al instante lo que se está reproduciendo
//    cuando el usuario empieza a hablar.

export class AudioEngine {
  constructor() {
    this.inCtx = null;        // AudioContext de entrada (micrófono)
    this.outCtx = null;       // AudioContext de salida (24 kHz)
    this.workletNode = null;
    this.micStream = null;
    this.sources = new Set(); // fuentes de reproducción activas
    this.nextStartTime = 0;
    this.micLevel = 0;
    this.outLevel = 0;
    this.onMicChunk = null;   // callback(ArrayBuffer pcm16@16k)
    this.muted = false;
    this.suppressUntil = 0;   // ignorar audio entrante hasta este instante (tras interrumpir)
  }

  async startMic(deviceId) {
    const constraints = {
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    };
    this.micStream = await navigator.mediaDevices.getUserMedia(constraints);
    this.inCtx = new (window.AudioContext || window.webkitAudioContext)();
    await this.inCtx.audioWorklet.addModule('js/pcm-worklet.js');

    const src = this.inCtx.createMediaStreamSource(this.micStream);
    this.workletNode = new AudioWorkletNode(this.inCtx, 'pcm-downsampler');
    this.workletNode.port.onmessage = (e) => {
      const { pcm, rms } = e.data;
      this.micLevel = rms;
      if (!this.muted && this.onMicChunk) this.onMicChunk(pcm);
    };
    src.connect(this.workletNode);
    // No conectamos el worklet a destino: solo procesa, no reproduce el mic.
  }

  // Crea (perezosamente) el contexto de salida a 24 kHz.
  _ensureOut() {
    if (!this.outCtx) {
      this.outCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
      this.nextStartTime = this.outCtx.currentTime;
    }
    if (this.outCtx.state === 'suspended') this.outCtx.resume();
  }

  // Reproduce un fragmento PCM 16-bit mono @24 kHz (ArrayBuffer).
  playChunk(arrayBuffer) {
    // Tras una interrupción, descarta el audio residual que ya venía en camino.
    if (performance.now() < this.suppressUntil) return;
    this._ensureOut();
    const ctx = this.outCtx;
    const int16 = new Int16Array(arrayBuffer);
    if (int16.length === 0) return;

    const f32 = new Float32Array(int16.length);
    let sum = 0;
    for (let i = 0; i < int16.length; i++) {
      const v = int16[i] / 32768;
      f32[i] = v;
      sum += v * v;
    }
    this.outLevel = Math.sqrt(sum / int16.length);

    const audioBuf = ctx.createBuffer(1, f32.length, 24000);
    audioBuf.copyToChannel(f32, 0);

    const node = ctx.createBufferSource();
    node.buffer = audioBuf;
    node.connect(ctx.destination);

    const now = ctx.currentTime;
    // si nos quedamos sin cola, reancla al presente (con un colchón pequeño)
    if (this.nextStartTime < now + 0.02) this.nextStartTime = now + 0.02;
    node.start(this.nextStartTime);
    this.nextStartTime += audioBuf.duration;

    this.sources.add(node);
    node.onended = () => {
      this.sources.delete(node);
      if (this.sources.size === 0) this.outLevel = 0;
    };
  }

  // Detiene al instante toda la reproducción pendiente (interrupción).
  interrupt() {
    for (const node of this.sources) {
      try { node.onended = null; node.stop(); } catch (_) {}
    }
    this.sources.clear();
    this.outLevel = 0;
    if (this.outCtx) this.nextStartTime = this.outCtx.currentTime;
    // Silenciar ~250 ms para tragarse los fragmentos en vuelo del turno cortado.
    this.suppressUntil = performance.now() + 250;
  }

  setMuted(m) { this.muted = m; }

  stop() {
    this.interrupt();
    if (this.workletNode) { try { this.workletNode.disconnect(); } catch (_) {} }
    if (this.micStream) this.micStream.getTracks().forEach((t) => t.stop());
    if (this.inCtx) this.inCtx.close();
    this.micStream = null;
    this.workletNode = null;
    this.inCtx = null;
  }

  static async listMicrophones() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }
}

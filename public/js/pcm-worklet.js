// pcm-worklet.js — AudioWorkletProcessor que toma el micrófono (a la frecuencia
// del navegador, típicamente 48 kHz, float32) y entrega PCM 16-bit mono a 16 kHz,
// que es el formato de entrada que requiere la Live API de Gemini.
// Remuestreo lineal continuo (sin cortes entre bloques).

class PCMDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate; // muestras de entrada por cada salida
    this.carry = new Float32Array(0);
    this.pos = 0;
    this.outBuf = [];
    this.outTarget = 1600; // ~100 ms a 16 kHz por mensaje
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];

    // junta el remanente del bloque anterior con el nuevo bloque
    const buf = new Float32Array(this.carry.length + ch.length);
    buf.set(this.carry, 0);
    buf.set(ch, this.carry.length);

    let pos = this.pos;
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const s = buf[i] * (1 - frac) + buf[i + 1] * frac;
      this.outBuf.push(s);
      pos += this.ratio;
    }
    const consumed = Math.floor(pos);
    this.carry = buf.slice(consumed);
    this.pos = pos - consumed;

    if (this.outBuf.length >= this.outTarget) {
      const n = this.outBuf.length;
      const pcm = new Int16Array(n);
      let sum = 0;
      for (let k = 0; k < n; k++) {
        let v = this.outBuf[k];
        if (v > 1) v = 1; else if (v < -1) v = -1;
        pcm[k] = v < 0 ? v * 0x8000 : v * 0x7fff;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / n);
      this.port.postMessage({ pcm: pcm.buffer, rms }, [pcm.buffer]);
      this.outBuf = [];
    }
    return true;
  }
}

registerProcessor('pcm-downsampler', PCMDownsampler);

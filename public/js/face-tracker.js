// face-tracker.js — Detección de rostro en tiempo real con MediaPipe (BlazeFace).
// Corre en GPU (WebGL) para no frenar el audio. Devuelve el centro de la cara
// (normalizado 0..1 en el cuadro REAL de la cámara, sin espejo) varias veces por
// segundo, para que el gimbal te siga.

const WASM_DIR = new URL('vendor/mediapipe/wasm', document.baseURI).href;
const MODEL = new URL('vendor/mediapipe/blaze_face_short_range.tflite', document.baseURI).href;
const BUNDLE = new URL('vendor/mediapipe/vision_bundle.mjs', document.baseURI).href;
const MIN_INTERVAL = 70; // ms entre detecciones (~14 fps)

export class FaceTracker {
  constructor({ onFace, onLost } = {}) {
    this.onFace = onFace || (() => {});
    this.onLost = onLost || (() => {});
    this.detector = null;
    this.video = null;
    this.running = false;
    this.rafId = null;
    this.lastVideoTime = -1;
    this.lastDetect = 0;
  }

  async _ensure() {
    if (this.detector) return;
    const mp = await import(BUNDLE);
    const vision = await mp.FilesetResolver.forVisionTasks(WASM_DIR);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'VIDEO',
      minDetectionConfidence: 0.5,
    });
    try {
      this.detector = await mp.FaceDetector.createFromOptions(vision, opts('GPU'));
    } catch (e) {
      this.detector = await mp.FaceDetector.createFromOptions(vision, opts('CPU'));
    }
  }

  async start(videoEl) {
    this.video = videoEl;
    await this._ensure();
    this.running = true;
    this._loop();
  }

  _loop() {
    if (!this.running) return;
    const v = this.video;
    const now = performance.now();
    if (this.detector && v && v.readyState >= 2 && v.videoWidth &&
        v.currentTime !== this.lastVideoTime && now - this.lastDetect >= MIN_INTERVAL) {
      this.lastVideoTime = v.currentTime;
      this.lastDetect = now;
      try {
        const res = this.detector.detectForVideo(v, now);
        const face = this._pickFace(res, v.videoWidth, v.videoHeight);
        if (face) this.onFace(face.cx, face.cy, face.size);
        else this.onLost();
      } catch (e) { /* fotograma malo: ignorar */ }
    }
    this.rafId = requestAnimationFrame(() => this._loop());
  }

  // Elige la cara más grande, con leve preferencia a la más centrada.
  _pickFace(res, W, H) {
    const dets = res?.detections || [];
    if (!dets.length) return null;
    let best = null, bestRank = -Infinity;
    for (const d of dets) {
      const b = d.boundingBox;
      const cx = (b.originX + b.width / 2) / W;
      const cy = (b.originY + b.height / 2) / H;
      const area = (b.width * b.height) / (W * H);
      const rank = area - Math.hypot(cx - 0.5, cy - 0.5) * 0.25;
      if (rank > bestRank) { bestRank = rank; best = { cx, cy, size: Math.max(b.width / W, b.height / H) }; }
    }
    return best;
  }

  // Detiene el bucle pero CONSERVA el detector (recargar MediaPipe es caro).
  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.video = null;
    this.lastVideoTime = -1;
  }

  dispose() {
    this.stop();
    try { this.detector?.close(); } catch {}
    this.detector = null;
  }
}

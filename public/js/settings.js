// settings.js — Panel de Ajustes de Enith con GUARDADO AUTOMÁTICO.
// Cada cambio (voz, modelo, idioma, claves, palabra de activación…) se guarda
// y se aplica al instante. Avisa a app.js vía onChange(key, category) para que
// reconecte la sesión si hace falta (p. ej. cambio de voz inmediato).

const $ = (id) => document.getElementById(id);

const VOICES = [
  'Aoede', 'Kore', 'Leda', 'Callirrhoe', 'Autonoe', 'Despina', 'Erinome', 'Laomedeia',
  'Puck', 'Charon', 'Fenrir', 'Orus', 'Zephyr', 'Achernar', 'Achird', 'Algenib',
  'Algieba', 'Alnilam', 'Enceladus', 'Gacrux', 'Iapetus', 'Pulcherrima', 'Rasalgethi',
  'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zubenelgenubi',
];

const MODEL_PRESETS = [
  'gemini-3.1-flash-live-preview',
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-2.5-flash-live-preview',
  'gemini-3.5-live-translate-preview',
];

export class Settings {
  constructor({ onChange, toast } = {}) {
    this.onChange = onChange || (() => {});
    this.toast = toast || (() => {});
    this.cfg = {};
    this._fillStaticSelects();
    this._bind();
  }

  _fillStaticSelects() {
    VOICES.forEach((name) => $('sel-voice').appendChild(opt(name, name)));
  }

  _bind() {
    // Conexión
    on('in-gemini-key', 'change', () => {
      const v = $('in-gemini-key').value.trim();
      if (!v) return;
      this._save({ geminiApiKey: v }, 'geminiApiKey', 'live');
      $('in-gemini-key').value = '';
      setKeyState('gemini-key-state', true, 'Gemini');
    });
    on('sel-model', 'change', () => { this._syncModelCustom(); this._save({ model: getModel() }, 'model', 'live'); });
    on('in-model-custom', 'change', () => this._save({ model: getModel() }, 'model', 'live'));

    // Autocirugía (usa el mismo token de Gemini; solo el modelo de código)
    on('in-coding-model', 'change', () => this._save({ codingModel: $('in-coding-model').value.trim() }, 'codingModel', 'coding'));

    // Voz (cambio inmediato)
    on('sel-voice', 'change', () => this._save({ voice: $('sel-voice').value }, 'voice', 'live'));
    on('sel-lang', 'change', () => this._save({ language: $('sel-lang').value }, 'language', 'live'));
    on('txt-persona', 'change', () => this._save({ persona: $('txt-persona').value.trim() }, 'persona', 'live'));

    // Palabra de activación (openWakeWord)
    on('chk-always', 'change', () => this._save({ alwaysListening: $('chk-always').checked }, 'alwaysListening', 'wake'));
    on('sel-wakemodel', 'change', () => this._save({ wakeModel: $('sel-wakemodel').value }, 'wakeModel', 'wake'));
    on('rng-thr', 'input', () => { $('thr-val').textContent = $('rng-thr').value; });
    on('rng-thr', 'change', () => this._save({ wakeThreshold: Number($('rng-thr').value) }, 'wakeThreshold', 'wake'));
    on('file-oww', 'change', (e) => this._onOww(e));

    // Interfaz
    on('chk-life', 'change', () => this._save({ cameraLife: $('chk-life').checked }, 'cameraLife', 'camera'));
    on('rng-life', 'input', () => { $('life-val').textContent = $('rng-life').value; });
    on('rng-life', 'change', () => this._save({ cameraLifeIntensity: Number($('rng-life').value) }, 'cameraLifeIntensity', 'camera'));
    on('chk-gimbal', 'change', () => this._save({ gimbalBridge: $('chk-gimbal').checked }, 'gimbalBridge', 'camera'));
    on('chk-captions', 'change', () => this._save({ captions: $('chk-captions').checked }, 'captions', 'ui'));
    on('chk-vision', 'change', () => this._save({ vision: $('chk-vision').checked }, 'vision', 'ui'));
    on('chk-mouse-visible', 'change', () => this._save({ mouseVisible: $('chk-mouse-visible').checked }, 'mouseVisible', 'ui'));

    // Sistema (Electron)
    on('chk-autolaunch', 'change', async () => {
      if (window.api?.setAutoLaunch) { try { await window.api.setAutoLaunch($('chk-autolaunch').checked); } catch {} }
      this._flash();
    });
    on('chk-starthidden', 'change', () => this._save({ startHidden: $('chk-starthidden').checked }, 'startHidden', 'system'));
  }

  _syncModelCustom() {
    $('in-model-custom').classList.toggle('hidden', $('sel-model').value !== '__custom__');
  }

  async _onOww(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    let bin = '';
    const bytes = new Uint8Array(buf);
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    const base64 = btoa(bin);
    const name = file.name.replace(/\.onnx$/i, '') || 'enith';
    $('oww-state').textContent = `Cargado: ${file.name}`;
    $('oww-state').classList.add('ok');
    // Al subir un modelo, seleccionarlo automáticamente.
    $('sel-wakemodel').value = 'custom';
    this._save({ customModel: { name, base64 }, wakeModel: 'custom' }, 'customModel', 'wake');
  }

  async _save(partial, key, category) {
    try {
      const r = await fetch('api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      this.cfg = await r.json();
    } catch (e) {
      this.toast('No pude guardar el cambio.', true);
      return;
    }
    this._flash();
    this.onChange(key, category);
  }

  _flash() {
    const el = $('save-indicator');
    if (!el) return;
    el.textContent = 'Guardado ✓';
    el.classList.add('ok');
    clearTimeout(this._flashT);
    this._flashT = setTimeout(() => {
      el.textContent = 'Los cambios se guardan y aplican solos.';
      el.classList.remove('ok');
    }, 1400);
  }

  async load() {
    let cfg = {};
    try { cfg = await (await fetch('api/config')).json(); }
    catch { this.toast('No pude leer la configuración.', true); return; }
    this.cfg = cfg;

    $('in-gemini-key').value = '';
    setKeyState('gemini-key-state', cfg.geminiApiKeySet, 'Gemini');
    setModel(cfg.model);

    // Autocirugía (modelo de Gemini para código)
    $('in-coding-model').value = cfg.codingModel || 'gemini-2.5-pro';

    $('sel-voice').value = cfg.voice || 'Aoede';
    $('sel-lang').value = cfg.language ?? 'es-US';
    $('txt-persona').value = cfg.persona || '';

    $('chk-always').checked = Boolean(cfg.alwaysListening);
    $('sel-wakemodel').value = cfg.wakeModel || 'hey_jarvis';
    $('rng-thr').value = cfg.wakeThreshold ?? 0.5;
    $('thr-val').textContent = String(cfg.wakeThreshold ?? 0.5);
    if (cfg.customModel?.name) {
      $('oww-state').textContent = `Modelo cargado: "${cfg.customModel.name}"`;
      $('oww-state').classList.add('ok');
    }

    $('chk-captions').checked = cfg.captions !== false;
    $('chk-vision').checked = cfg.vision !== false;
    $('chk-mouse-visible').checked = cfg.mouseVisible !== false;
    $('chk-life').checked = cfg.cameraLife !== false;
    $('rng-life').value = cfg.cameraLifeIntensity ?? 0.5;
    $('life-val').textContent = String(cfg.cameraLifeIntensity ?? 0.5);
    $('chk-gimbal').checked = cfg.gimbalBridge === true;

    if (window.api?.getAutoLaunch) {
      $('sec-system').classList.remove('hidden');
      try { $('chk-autolaunch').checked = await window.api.getAutoLaunch(); } catch {}
      $('chk-starthidden').checked = cfg.startHidden !== false;
    }
  }

  sessionPrefs() {
    return {
      voice: $('sel-voice').value,
      language: $('sel-lang').value,
      persona: $('txt-persona').value.trim(),
    };
  }
}

// ---------- helpers ----------
function on(id, ev, fn) { const el = $(id); if (el) el.addEventListener(ev, fn); }
function opt(value, label) { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; }

function setKeyState(id, isSet, name) {
  const el = $(id);
  if (isSet) { el.textContent = `✓ ${name} configurada (deja en blanco para conservarla)`; el.classList.add('ok'); }
  else { el.textContent = `Aún sin clave de ${name}.`; el.classList.remove('ok'); }
}

function setModel(model) {
  const sel = $('sel-model');
  const isPreset = MODEL_PRESETS.includes(model);
  sel.value = isPreset ? model : '__custom__';
  const box = $('in-model-custom');
  if (isPreset || !model) { box.classList.add('hidden'); box.value = ''; }
  else { box.classList.remove('hidden'); box.value = model; }
}

function getModel() {
  const sel = $('sel-model').value;
  if (sel === '__custom__') return $('in-model-custom').value.trim() || 'gemini-3.1-flash-live-preview';
  return sel;
}

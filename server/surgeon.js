// surgeon.js — "Autocirugía": Enith lee y modifica su propio código para
// auto-implementarse funciones o auto-configurarse cuando el usuario se lo pide.
//
// Usa el MISMO token de Gemini (un modelo de Gemini bueno para código) para
// generar los cambios, y los aplica con RED DE SEGURIDAD:
//   1) respalda cada archivo antes de tocarlo,
//   2) escribe los cambios,
//   3) verifica la sintaxis de los .js/.cjs/.mjs (node --check),
//   4) si algo no compila, REVIERTE todo y reporta el error.
// Así nunca se deja a sí misma con código roto.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(__dirname, '..');

// Archivos de su propio código que puede leer y modificar (su "cuerpo").
const SOURCE_FILES = [
  'server/index.js', 'server/gemini.js', 'server/config.js', 'server/surgeon.js',
  'server/standalone.js', 'server/check.js',
  'public/index.html', 'public/css/style.css',
  'public/js/app.js', 'public/js/orb.js', 'public/js/audio.js', 'public/js/wakeword.js',
  'public/js/settings.js', 'public/js/camera-control.js', 'public/js/face-tracker.js',
  'public/js/web-browser.js', 'public/js/pcm-worklet.js',
  'electron/main.cjs', 'electron/preload.cjs',
  'package.json', 'README.md',
];

let lastBackupDir = null;

function readSource() {
  const out = [];
  for (const rel of SOURCE_FILES) {
    const p = path.join(ROOT, rel);
    try { out.push({ path: rel, content: fs.readFileSync(p, 'utf8') }); } catch {}
  }
  return out;
}

// Lista los archivos y un resumen, para que Enith "se conozca".
export function describeSelf() {
  const files = readSource();
  return files.map((f) => `${f.path} (${f.content.split('\n').length} líneas)`).join('\n');
}

// ---------- Modelo de programación (Gemini, con el mismo token) ----------
async function callCoder(cfg, system, user) {
  const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  const model = cfg.codingModel || 'gemini-2.5-pro';
  const resp = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: user }] }],
    config: { systemInstruction: system, temperature: 0, maxOutputTokens: 60000 },
  });
  const text = resp.text || '';
  if (!text) throw new Error('el modelo no devolvió contenido');
  return text;
}

function extractJson(text) {
  // bloque ```json ... ``` o el primer objeto {...}
  let m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  let raw = m ? m[1] : text;
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  if (s >= 0 && e > s) raw = raw.slice(s, e + 1);
  return JSON.parse(raw);
}

function checkSyntax(absPath) {
  return new Promise((resolve) => {
    if (!/\.(c?js|mjs)$/.test(absPath)) return resolve(null);
    execFile(process.execPath, ['--check', absPath], (err, _o, stderr) => resolve(err ? (stderr || err.message) : null));
  });
}

// ---------- La cirugía ----------
export async function performSurgery(request, cfg, stamp) {
  if (!cfg || !cfg.geminiApiKey) {
    return { ok: false, error: 'Para auto-modificarme necesito la API key de Gemini configurada en Ajustes.' };
  }
  const files = readSource();
  const system = [
    'Eres Enith, una asistente que MODIFICA SU PROPIO código fuente (app de escritorio: Electron + Node.js + frontend web sin bundler).',
    'Te dan TODOS tus archivos fuente y una petición. Devuelve los cambios necesarios.',
    'REGLAS ESTRICTAS:',
    '- Responde SOLO con un bloque ```json con la forma {"summary": "...", "files": [{"path": "ruta/rel", "content": "CONTENIDO COMPLETO NUEVO DEL ARCHIVO"}]}.',
    '- Incluye únicamente los archivos que creas o modificas, con su contenido ÍNTEGRO (no diffs, no fragmentos).',
    '- No toques node_modules, dist, ni public/vendor. Mantén el estilo y los comentarios en español del proyecto.',
    '- Código correcto y conservador: cambios mínimos para cumplir la petición sin romper lo existente.',
    '- El frontend son módulos ES nativos servidos por Express; el main de Electron es CommonJS (.cjs).',
    '- summary: explica en 1-2 frases, en español, qué cambiaste.',
  ].join('\n');
  const user = 'PETICIÓN: ' + request + '\n\n=== MIS ARCHIVOS FUENTE ===\n' +
    files.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join('\n\n');

  let parsed;
  try {
    const text = await callCoder(cfg, system, user);
    parsed = extractJson(text);
  } catch (e) {
    return { ok: false, error: 'El modelo de programación falló: ' + (e?.message || e) };
  }
  const edits = Array.isArray(parsed?.files) ? parsed.files : [];
  if (!edits.length) return { ok: false, error: 'No generé cambios. ' + (parsed?.summary || '') };

  const backupDir = path.join(ROOT, '.enith-backups', String(stamp || 'surgery'));
  fs.mkdirSync(backupDir, { recursive: true });
  const applied = [];
  try {
    for (const ed of edits) {
      if (!ed.path || typeof ed.content !== 'string') continue;
      if (/(^|\/)(node_modules|dist|\.git)\//.test(ed.path) || ed.path.includes('vendor/')) continue;
      const abs = path.join(ROOT, ed.path);
      if (!abs.startsWith(ROOT)) continue; // no escapar del proyecto
      // respaldo
      if (fs.existsSync(abs)) {
        const bpath = path.join(backupDir, ed.path);
        fs.mkdirSync(path.dirname(bpath), { recursive: true });
        fs.copyFileSync(abs, bpath);
      } else {
        applied.push({ abs, rel: ed.path, created: true });
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, ed.content, 'utf8');
      applied.push({ abs, rel: ed.path, backupDir });
    }
    // chequeo de sintaxis
    for (const ed of edits) {
      const err = await checkSyntax(path.join(ROOT, ed.path));
      if (err) throw new Error('El archivo ' + ed.path + ' quedaría con un error de sintaxis: ' + err.slice(0, 200));
    }
  } catch (e) {
    revertFrom(backupDir, edits); // deshacer todo
    return { ok: false, error: 'Cambios revertidos por seguridad: ' + (e?.message || e) };
  }

  lastBackupDir = backupDir;
  return { ok: true, summary: parsed.summary || 'Listo.', changed: edits.map((e) => e.path), backupDir };
}

function revertFrom(backupDir, edits) {
  for (const ed of edits) {
    const abs = path.join(ROOT, ed.path);
    const bpath = path.join(backupDir, ed.path);
    try {
      if (fs.existsSync(bpath)) fs.copyFileSync(bpath, abs);     // restaurar original
      else if (fs.existsSync(abs)) fs.unlinkSync(abs);            // era nuevo: borrar
    } catch {}
  }
}

export function revertLast() {
  if (!lastBackupDir || !fs.existsSync(lastBackupDir)) return { ok: false, error: 'No hay una cirugía reciente que revertir.' };
  // restaurar todos los archivos del último respaldo
  const restore = (dir, rel = '') => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const r = path.join(rel, name);
      if (fs.statSync(p).isDirectory()) restore(p, r);
      else { try { fs.copyFileSync(p, path.join(ROOT, r)); } catch {} }
    }
  };
  restore(lastBackupDir);
  const dir = lastBackupDir; lastBackupDir = null;
  return { ok: true, summary: 'Revertí mis últimos cambios desde ' + path.basename(dir) + '.' };
}

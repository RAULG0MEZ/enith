// check.js — Diagnóstico rápido: confirma que tu API key y el modelo funcionan
// con la Live API (audio nativo), sin micrófono ni navegador.
//   Uso:  npm run check
//
// Conecta, pide a Enith que diga una frase y confirma que llega audio de vuelta.

import 'dotenv/config';
import { GoogleGenAI, Modality } from '@google/genai';

const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const MODEL = process.env.ENITH_MODEL || 'gemini-3.1-flash-live-preview';

if (!API_KEY) {
  console.error('⚠️  Falta GEMINI_API_KEY en .env');
  process.exit(1);
}

console.log(`\n  Probando conexión con ${MODEL}…\n`);

const isNative = /native-audio/.test(MODEL);
let audioBytes = 0;
let gotText = false;
let done = false;

function finish(ok, extra = '') {
  if (done) return;
  done = true;
  if (ok) {
    console.log(`\n  ✅ ¡Funciona! Recibí ${audioBytes} bytes de audio de Enith.${extra ? '\n  ' + extra : ''}\n`);
    process.exit(0);
  } else {
    console.error(`\n  ❌ ${extra}\n`);
    process.exit(1);
  }
}

try {
  const ai = new GoogleGenAI({
    apiKey: API_KEY,
    ...(isNative ? { httpOptions: { apiVersion: 'v1alpha' } } : {}),
  });

  const config = {
    responseModalities: [Modality.AUDIO],
    systemInstruction: { parts: [{ text: 'Te llamas Enith. Responde en español, breve.' }] },
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } },
    outputAudioTranscription: {},
  };
  if (isNative) {
    config.enableAffectiveDialog = true;
    config.proactivity = { proactiveAudio: true };
  }

  const session = await ai.live.connect({
    model: MODEL,
    config,
    callbacks: {
      onopen: () => {
        console.log('  • Conectado. Pidiendo una frase de prueba…');
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: 'Di: Hola, soy Enith, todo funciona.' }] }],
          turnComplete: true,
        });
      },
      onmessage: (msg) => {
        if (msg.data) audioBytes += Buffer.from(msg.data, 'base64').length;
        const t = msg.serverContent?.outputTranscription?.text;
        if (t) { process.stdout.write(gotText ? t : '  • Enith dice: ' + t); gotText = true; }
        if (msg.serverContent?.turnComplete) {
          try { session.close(); } catch {}
          finish(audioBytes > 0, audioBytes > 0 ? '' : 'Conectó pero no llegó audio. Revisa el modelo.');
        }
      },
      onerror: (e) => finish(false, 'Error: ' + (e?.message || e)),
      onclose: (e) => { if (!done) finish(audioBytes > 0, audioBytes > 0 ? '' : 'Cerró sin audio: ' + (e?.reason || '')); },
    },
  });

  setTimeout(() => finish(audioBytes > 0, audioBytes > 0 ? '' : 'Tiempo de espera agotado (15 s).'), 15000);
} catch (e) {
  finish(false, 'No se pudo conectar: ' + (e?.message || e) +
    '\n  Sugerencia: prueba ENITH_MODEL=gemini-2.5-flash-live-preview en .env si tu key no tiene acceso al modelo native-audio.');
}

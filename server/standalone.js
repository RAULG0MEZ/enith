// standalone.js — Arranque en modo SERVIDOR/WEB (sin Electron).
// Útil para correr Enith en localhost o desplegarla en un servidor online.
//   npm start

import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from './config.js';
import { startServer } from './index.js';

const PORT = Number(process.env.PORT) || 8787;
const CONFIG_PATH = process.env.ENITH_CONFIG_PATH || path.join(os.homedir(), '.enith', 'config.json');

const configStore = createConfigStore(CONFIG_PATH);

const { url } = await startServer({ configStore, port: PORT });

console.log(`\n  ✦ Enith está lista (modo servidor).`);
console.log(`  ✦ Abre  ${url.replace('127.0.0.1', 'localhost')}  en Chrome.`);
console.log(`  ✦ Config: ${CONFIG_PATH}`);
const cfg = configStore.get();
if (!cfg.geminiApiKey) {
  console.log(`  ⚠️  Sin API key todavía: ábrela en Ajustes ⚙️ o pon GEMINI_API_KEY en .env\n`);
} else {
  console.log(`  ✦ Modelo: ${cfg.model}\n`);
}

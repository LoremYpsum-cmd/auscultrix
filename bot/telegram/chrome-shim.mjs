/**
 * Stand-in for the chrome.* APIs used by lib/, so the extension's own modules
 * run in Node. Storage is per Telegram chat: the bot swaps the active store
 * before each request (requests run one at a time).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let active = new Map();
export function useStore(map) { active = map; }

const area = () => ({
  async get(keys) {
    const res = {};
    const read = (k) => (active.has(k) ? structuredClone(active.get(k)) : undefined);
    if (keys == null) { for (const [k, v] of active) res[k] = structuredClone(v); }
    else if (typeof keys === 'string') { const v = read(keys); if (v !== undefined) res[keys] = v; }
    else if (Array.isArray(keys)) { for (const k of keys) { const v = read(k); if (v !== undefined) res[k] = v; } }
    else { for (const [k, d] of Object.entries(keys)) { const v = read(k); res[k] = v === undefined ? d : v; } }
    return res;
  },
  async set(obj) { for (const [k, v] of Object.entries(obj || {})) v === undefined ? active.delete(k) : active.set(k, structuredClone(v)); },
  async remove(keys) { for (const k of [].concat(keys || [])) active.delete(k); },
  async clear() { active.clear(); },
});
const session = new Map();

globalThis.chrome = {
  runtime: {
    id: 'auscultrix-telegram',
    getURL: (p) => pathToFileURL(join(ROOT, String(p).replace(/^\//, ''))).href,
    getManifest: () => ({ name: 'Auscultrix', version: '' }),
    sendMessage: async () => ({ ok: true }),
    onMessage: { addListener() {} },
  },
  storage: {
    local: area(),
    session: {
      async get(k) { const r = {}; for (const key of [].concat(k || [])) if (session.has(key)) r[key] = session.get(key); return r; },
      async set(o) { for (const [k, v] of Object.entries(o || {})) session.set(k, v); },
      async remove(k) { for (const key of [].concat(k || [])) session.delete(key); },
    },
    onChanged: { addListener() {} },
  },
  i18n: { getMessage: () => '', getUILanguage: () => 'it' },
};

// fetch() of the extension's own files (file:// URLs) reads them from disk.
const netFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (url && url.startsWith('file:')) {
    try {
      const body = await readFile(fileURLToPath(url));
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    } catch {
      return new Response('', { status: 404 });
    }
  }
  return netFetch(input, init);
};

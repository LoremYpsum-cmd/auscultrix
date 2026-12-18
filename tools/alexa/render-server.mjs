#!/usr/bin/env node
/**
 * Local helper to record the soundscapes for the Alexa skill.
 * Serves the repository read-only and saves the WAV files the page
 * tools/alexa/render.html posts to /save, in alexa/audio-wav/.
 *   node tools/alexa/render-server.mjs [port]  →  http://127.0.0.1:5191/tools/alexa/render.html
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'alexa', 'audio-wav');
const PORT = Number(process.argv[2]) || 5191;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };

http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === 'POST' && url.pathname === '/save') {
    const name = String(url.searchParams.get('name') || '');
    if (!/^[a-z0-9-]+\.(wav|json)$/.test(name)) { res.writeHead(400); return res.end('bad name'); }
    fs.mkdirSync(OUT, { recursive: true });
    const ws = fs.createWriteStream(path.join(OUT, name));
    req.pipe(ws);
    ws.on('finish', () => { res.writeHead(200); res.end('ok'); });
    return;
  }
  const file = path.join(ROOT, path.normalize(decodeURIComponent(url.pathname)));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`render server on http://127.0.0.1:${PORT}/tools/alexa/render.html`));

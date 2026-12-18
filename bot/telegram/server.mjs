#!/usr/bin/env node
/**
 * Auscultrix on Telegram as a small web service (webhook), for a host that keeps
 * it online: Deno Deploy (entrypoint: bot/telegram/server.mjs) or any Node host.
 *
 * Environment:
 *   TELEGRAM_BOT_TOKEN        the bot token from @BotFather
 *   TELEGRAM_WEBHOOK_SECRET   random string; Telegram sends it back in a header
 *   PORT                      (Node hosts) port to listen on, default 8000
 *
 *   ALEXA_SKILL_ID            (optional) only accept Alexa requests for this skill
 *   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
 *                             (optional) music on the owner's Echo via Spotify Connect
 *
 * Routes: POST /telegram (Telegram webhook), POST /alexa (Alexa skill),
 * GET /audio/<name>.mp3 (the recorded soundscapes the skill plays).
 *
 * Telegram must be told the address once:
 *   node bot/telegram/bot.mjs --set-webhook https://bot.example.com/telegram <secret>
 *
 * Chat data: Deno KV on Deno Deploy, otherwise files (AUSCULTRIX_STATE_DIR).
 * What people write is never stored, as in the extension.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureStorage, handle } from './bot.mjs';
import { handleAlexa } from '../alexa/skill.mjs';
import { verifyAlexaRequest } from '../alexa/verify.mjs';

const AUDIO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'alexa', 'audio');

const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
if (!SECRET) {
  console.error('Manca TELEGRAM_WEBHOOK_SECRET');
  process.exit(1);
}

if (globalThis.Deno?.openKv) {
  const kv = await globalThis.Deno.openKv();
  const key = (id) => ['auscultrix-chat', String(id)];
  configureStorage({
    async load(id) { return (await kv.get(key(id))).value ?? null; },
    async save(id, obj) { await kv.set(key(id), obj); },
    async remove(id) { await kv.delete(key(id)); },
  });
}

// One update at a time per instance: the chrome.storage stand-in is shared.
let queue = Promise.resolve();
const enqueue = (fn) => (queue = queue.then(fn, fn));

function readBody(req, res, done) {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1 << 20) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => done(Buffer.concat(chunks)));
}

/** MP3 with Range support (Alexa resumes and seeks with byte ranges). */
function serveAudio(req, res, name) {
  const file = path.join(AUDIO_DIR, name);
  let stat;
  try { stat = fs.statSync(file); } catch { res.writeHead(404).end(); return; }
  const headers = { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    let start = m[1] === '' ? stat.size - Number(m[2]) : Number(m[1]);
    let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : stat.size - 1;
    if (!(start >= 0 && start <= end && end < stat.size)) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': stat.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && urlPath === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Auscultrix su Telegram: https://t.me/Auscultrix_bot\n');
    return;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && /^\/audio\/[a-z0-9-]+\.mp3$/.test(urlPath)) {
    serveAudio(req, res, urlPath.slice('/audio/'.length));
    return;
  }
  if (req.method === 'POST' && urlPath === '/alexa') {
    readBody(req, res, async (raw) => {
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { res.writeHead(400).end(); return; }
      const r = body?.request || {};
      // Only the kind of request, never what was said.
      console.log('alexa', r.type, r.intent?.name || '', r.locale || '');
      const why = await verifyAlexaRequest(raw, req.headers, body);
      if (why) { console.warn('alexa rejected:', why); res.writeHead(400).end(); return; }
      enqueue(() => handleAlexa(body))
        .then((out) => { res.writeHead(200, { 'content-type': 'application/json;charset=UTF-8' }); res.end(JSON.stringify(out)); })
        .catch((err) => { console.error('alexa failed', err); res.writeHead(500).end(); });
    });
    return;
  }
  if (req.method !== 'POST' || urlPath !== '/telegram') {
    res.writeHead(404).end();
    return;
  }
  if (req.headers['x-telegram-bot-api-secret-token'] !== SECRET) {
    res.writeHead(403).end();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1 << 20) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    let update;
    try { update = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
    enqueue(() => handle(update))
      .catch((err) => console.error('update failed', err))
      .finally(() => res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'));
  });
});

const port = Number(process.env.PORT || 8000);
server.listen(port, () => console.log(`Auscultrix webhook in ascolto su :${port}/telegram`));

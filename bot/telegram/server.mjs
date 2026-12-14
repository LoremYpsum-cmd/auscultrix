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
 * Telegram must be told the address once:
 *   node bot/telegram/bot.mjs --set-webhook https://bot.example.com/telegram <secret>
 *
 * Chat data: Deno KV on Deno Deploy, otherwise files (AUSCULTRIX_STATE_DIR).
 * What people write is never stored, as in the extension.
 */
import http from 'node:http';
import { configureStorage, handle } from './bot.mjs';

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

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Auscultrix su Telegram: https://t.me/Auscultrix_bot\n');
    return;
  }
  if (req.method !== 'POST' || path !== '/telegram') {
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

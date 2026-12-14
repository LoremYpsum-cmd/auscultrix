#!/usr/bin/env node
/**
 * Auscultrix on Telegram: the extension's engine (lib/, data/) answering in a
 * chat, with no web page in between. No dependencies: Node 20+ and the Bot API.
 *
 *   node bot/telegram/bot.mjs                 always on (long polling)
 *   node bot/telegram/bot.mjs --update < u.json   one update from stdin (webhook,
 *                                             used by server/webhook.php on a PHP host)
 *   node bot/telegram/bot.mjs --set-webhook <https url> <secret>
 *   node bot/telegram/bot.mjs --delete-webhook
 * Token: TELEGRAM_BOT_TOKEN, or the file named by AUSCULTRIX_TOKEN_FILE,
 * or bot/telegram/.token. Chat data: AUSCULTRIX_STATE_DIR or bot/telegram/state.
 *
 * What is kept, per chat, in bot/telegram/state/<chat>.json: the same things the
 * extension keeps on the computer (numbers about past sessions, tracks already
 * offered, collection and zone). What you write is used for the answer and
 * then dropped: it is never saved.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useStore } from './chrome-shim.mjs';
import * as E from './engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = process.env.AUSCULTRIX_STATE_DIR || join(HERE, 'state');
const TOKEN_FILE = process.env.AUSCULTRIX_TOKEN_FILE || join(HERE, '.token');
const TOKEN = process.env.TELEGRAM_BOT_TOKEN ||
  (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : '');
if (!TOKEN) {
  console.error('Manca il token: TELEGRAM_BOT_TOKEN=… oppure bot/telegram/.token');
  process.exit(1);
}
const API = `https://api.telegram.org/bot${TOKEN}`;

async function call(method, body) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) console.warn(method, json.description || res.status);
  return json.result;
}

// ---------- per-chat storage (what the extension keeps in chrome.storage.local)
// Default: one JSON file per chat in STATE. A server can plug in another backend
// (server.mjs uses Deno KV on Deno Deploy) and turn off the in-memory cache, since
// several instances may answer the same chat.
let backend = {
  async load(chatId) {
    try { return JSON.parse(await readFile(join(STATE, `${chatId}.json`), 'utf8')); } catch { return null; }
  },
  async save(chatId, obj) {
    await mkdir(STATE, { recursive: true });
    await writeFile(join(STATE, `${chatId}.json`), JSON.stringify(obj));
  },
  async remove(chatId) { await rm(join(STATE, `${chatId}.json`), { force: true }); },
};
let cacheStores = true;
export function configureStorage(b, { cache = false } = {}) { backend = b; cacheStores = cache; }

const stores = new Map();
async function storeFor(chatId) {
  if (cacheStores && stores.has(chatId)) return stores.get(chatId);
  const obj = await backend.load(chatId);
  const map = new Map(Object.entries(obj || {}));
  stores.set(chatId, map);
  return map;
}
async function saveStore(chatId) {
  const map = stores.get(chatId);
  if (!map || !map.size) return;
  await backend.save(chatId, Object.fromEntries(map));
}

// In memory only: last mood (numbers) and playlist, text waiting for an energy.
const live = new Map();
const liveFor = (id) => live.get(id) || (live.set(id, {}), live.get(id));

// ---------- texts
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const L = (lang, it, en) => (lang === 'en' ? en : it);

function chipKeyboard() {
  const rows = [];
  for (let i = 0; i < E.CHIPS.length; i += 2) {
    rows.push(E.CHIPS.slice(i, i + 2).map(([key]) => ({ text: E.t(key), callback_data: `chip:${key}` })));
  }
  return { inline_keyboard: rows };
}

function energyKeyboard(lang) {
  const steps = [10, 30, 50, 70, 90];
  return {
    inline_keyboard: [
      steps.map((p) => ({ text: `${p}%`, callback_data: `energy:${p}` })),
      [{ text: L(lang, 'Non lo so: 50%', "Not sure: 50%"), callback_data: 'energy:50' }],
    ],
  };
}

function trackLine(tr, i) {
  return `${i + 1}. <a href="${esc(E.trackUrl(tr))}">${esc(tr.title)}</a> · ${esc(tr.artist)} · E ${Math.round((tr.energy ?? 0.5) * 100)}%`;
}

function playlistMessage(state, lang, { all = false } = {}) {
  const { tracks, geoLine } = state;
  const shown = all ? tracks : tracks.slice(0, 10);
  const head = `<b>${esc(E.t('playlistHeading'))}</b>${geoLine ? `\n<i>${esc(geoLine)}</i>` : ''}`;
  const body = shown.map(trackLine).join('\n');
  const rows = [];
  const queue = E.queueUrl(tracks);
  if (queue) rows.push([{ text: L(lang, '▶️ Ascolta la sessione su YouTube', '▶️ Play the session on YouTube'), url: queue }]);
  else if (tracks[0]) rows.push([{ text: L(lang, '▶️ Primo brano', '▶️ First track'), url: E.trackUrl(tracks[0]) }]);
  if (!all && tracks.length > shown.length) {
    rows.push([{ text: E.t('playlistShowAll', [String(tracks.length)]), callback_data: 'all' }]);
  }
  rows.push([{ text: E.t('btnMoreResults'), callback_data: 'again' }]);
  if (!tracks.length) {
    return { text: `${head}\n${esc(L(lang, 'Nessun brano per questa zona e questo umore. Prova /zona mondo.', 'No tracks for this zone and mood. Try /zone world.'))}`, reply_markup: { inline_keyboard: rows.slice(-1) } };
  }
  // Telegram caps a message at 4096 characters.
  let text = `${head}\n\n${body}`;
  while (text.length > 4000) text = text.slice(0, text.lastIndexOf('\n'));
  return { text, reply_markup: { inline_keyboard: rows } };
}

async function send(chatId, text, extra = {}) {
  return call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
}

// ---------- what the bot does (exact: music only, no books, films or soundscape)
const WHAT_IT = 'Auscultrix ti chiede come stai e prepara una playlist fino a 40 brani: parte vicina a come ti senti e poi si sposta piano per stabilizzarti. È un\'opera di arti digitali, non un dispositivo medico e non sostituisce una cura. Se stai male, parlane con qualcuno di fiducia.';
const WHAT_EN = 'Auscultrix asks how you feel and prepares a playlist of up to 40 tracks: it starts close to how you feel, then moves gently to steady you. It is a digital artwork, not a medical device, and does not replace care. If you are struggling, talk to someone you trust.';

const DESCRIPTION = {
  it: 'Scrivi come stai o tocca un\'etichetta, poi scegli la tua energia: Auscultrix prepara una playlist fino a 40 brani che parte vicina a come ti senti e poi si sposta piano per stabilizzarti. I brani si aprono su YouTube, uno per uno o, quando possibile, in una coda unica. Con /zona scegli da dove viene la musica, con /impostazioni la collezione. Non è un dispositivo medico. Se stai male: /aiuto.',
  en: 'Write how you feel or tap a label, then pick your energy: Auscultrix prepares a playlist of up to 40 tracks that starts close to how you feel and moves gently to steady you. Tracks open on YouTube, one by one or, when possible, as a single queue. /zone sets where the music comes from, /settings the collection. Not a medical device. If you are struggling: /help.',
};
const SHORT = {
  it: 'Una playlist fino a 40 brani vicina a come stai, da ascoltare su YouTube. Non è un dispositivo medico.',
  en: 'A playlist of up to 40 tracks close to how you feel, played on YouTube. Not a medical device.',
};

// ---------- actions
async function welcome(chatId, lang) {
  const lines = [
    `<b>Auscultrix</b>`,
    // Not the panel's notice: the bot offers music only, and words do leave the computer.
    esc(L(lang, WHAT_IT, WHAT_EN)),
    '',
    `1. ${esc(E.t('onboardStep1'))}`,
    `2. ${esc(L(lang, 'Scegli la tua energia: preparo la musica vicina a come ti senti, poi si sposta piano.', 'Pick your energy: the music starts close to how you feel, then moves gently.'))}`,
    `3. ${esc(L(lang, 'Puoi fermarti quando vuoi. Con /aiuto trovi sempre chi può aiutarti.', 'You can stop whenever you like. /help always shows who can help.'))}`,
    '',
    `<i>${esc(L(lang,
      'Quello che scrivi passa da Telegram per arrivare qui; il bot lo usa per rispondere e non lo salva. Restano solo numeri sulle sessioni (/dati), e /cancella li toglie tutti.',
      'What you write goes through Telegram to reach this bot; it is used to answer and never saved. Only numbers about sessions stay (/data), and /forget removes them all.'))}</i>`,
  ];
  await send(chatId, lines.join('\n'));
  await askMood(chatId);
}

async function askMood(chatId) {
  await send(chatId, `<b>${esc(E.t('moodHeading'))}</b>\n${esc(E.t('moodChipGroup'))}`, { reply_markup: chipKeyboard() });
}

async function runSession(chatId, lang, { input, energyPct }) {
  await call('sendChatAction', { chat_id: chatId, action: 'typing' });
  const r = await E.startSession({ input, energyPct });
  const st = liveFor(chatId);
  Object.assign(st, { mood: r.mood, level: r.level, tracks: r.tracks, geoLine: r.geoLine });
  const card = E.safetyCard(r.level);
  // In a crisis the help card comes first and the music waits for a tap.
  if (card) await send(chatId, `<b>${esc(card.split('\n')[0])}</b>\n${esc(card.split('\n').slice(1).join('\n'))}`);
  const [a, b] = E.insight(r.mood, r.level);
  if (r.level === 'crisis') {
    await send(chatId, esc([a, b].filter(Boolean).join('\n\n')), {
      reply_markup: { inline_keyboard: [[{ text: L(lang, 'La musica, quando vuoi', 'The music, when you want'), callback_data: 'show' }]] },
    });
    return;
  }
  await send(chatId, `<b>${esc(E.t('insightHeading') || L(lang, 'Quello che colgo', 'What I notice'))}</b>\n${esc(a)}\n\n${esc(b)}`);
  const { text, ...rest } = playlistMessage(st, lang);
  await send(chatId, text, rest);
}

async function settingsMessage(chatId, lang) {
  const s = await E.settings();
  const text = [
    `<b>${esc(E.t('musicCatalogLabel'))}</b>: ${esc(s.catalog === E.MUSIC_CATALOG_KNOWN ? E.t('musicCatalogKnown') : E.t('musicCatalogEmerging'))}`,
    `<b>${esc(L(lang, 'Zona', 'Zone'))}</b>: ${esc(E.zoneLabel(s.zone))}`,
    '',
    esc(L(lang, 'Per la zona scrivi /zona e un nome: /zona Pesaro, /zona Sicilia, /zona Giappone, /zona mondo.',
      'For the zone type /zone and a name: /zone Pesaro, /zone Sicily, /zone Japan, /zone world.')),
  ].join('\n');
  await send(chatId, text, {
    reply_markup: { inline_keyboard: [[
      { text: E.t('musicCatalogEmerging'), callback_data: `cat:${E.MUSIC_CATALOG_EMERGING}` },
      { text: E.t('musicCatalogKnown'), callback_data: `cat:${E.MUSIC_CATALOG_KNOWN}` },
    ]] },
  });
}

// ---------- updates
async function onMessage(msg) {
  const chatId = msg.chat.id;
  const lang = String(msg.from?.language_code || 'it').startsWith('en') ? 'en' : 'it';
  await E.setLanguage(lang);
  const text = String(msg.text || '').trim();
  if (!text) return;
  const [cmd, ...rest] = text.split(/\s+/);
  const arg = rest.join(' ');
  switch (cmd.toLowerCase().replace(/@.*$/, '')) {
    case '/start': return welcome(chatId, lang);
    case '/umore': case '/mood': return askMood(chatId);
    case '/impostazioni': case '/settings': return settingsMessage(chatId, lang);
    case '/zona': case '/zone': {
      const z = E.findZone(arg);
      if (!z) return send(chatId, esc(L(lang, `Non trovo «${arg}». Prova con una città, una regione o un paese.`, `I can't find "${arg}". Try a city, a region or a country.`)));
      await E.setZone(z.id);
      return send(chatId, esc(L(lang, `Zona: ${E.zoneLabel(z.id)}. La prossima playlist parte da qui.`, `Zone: ${E.zoneLabel(z.id)}. The next playlist starts from here.`)));
    }
    case '/dati': case '/data':
      return send(chatId, `<b>${esc(E.t('yourDataHeading'))}</b>\n${esc(await E.userModelSummary(lang))}`);
    case '/cancella': case '/forget':
      await E.forgetEverything();
      live.delete(chatId);
      await backend.remove(chatId);
      stores.set(chatId, new Map());
      useStore(stores.get(chatId));
      return send(chatId, esc(L(lang, 'Fatto: ho cancellato tutto quello che avevo su di te.', 'Done: everything I had about you is gone.')));
    case '/aiuto': case '/help':
      return send(chatId, esc(E.safetyCard('crisis')));
    default:
      if (text.startsWith('/')) return askMood(chatId);
      // Words about ending one's life: help first, no question about energy.
      if (E.assessLevel(text) === 'crisis') return runSession(chatId, lang, { input: text, energyPct: 50 });
      // Free words: as in the panel, then the energy (kept in memory until then).
      liveFor(chatId).pending = text;
      return send(chatId, `<b>${esc(E.t('energyLabel'))}</b>`, { reply_markup: energyKeyboard(lang) });
  }
}

async function onCallback(q) {
  const chatId = q.message?.chat?.id;
  if (chatId == null) return;
  const lang = String(q.from?.language_code || 'it').startsWith('en') ? 'en' : 'it';
  await E.setLanguage(lang);
  await call('answerCallbackQuery', { callback_query_id: q.id });
  const data = String(q.data || '');
  const st = liveFor(chatId);
  if (data.startsWith('chip:')) {
    const chip = E.CHIPS.find(([k]) => k === data.slice(5));
    if (chip) return runSession(chatId, lang, { input: E.t(chip[0]), energyPct: chip[1] });
  }
  if (data.startsWith('energy:')) {
    const input = st.pending;
    delete st.pending;
    if (!input) return askMood(chatId);
    return runSession(chatId, lang, { input, energyPct: Number(data.slice(7)) });
  }
  if (data.startsWith('cat:')) {
    await E.setCatalog(data.slice(4));
    return settingsMessage(chatId, lang);
  }
  if (!st.mood) return askMood(chatId);
  if (data === 'again') {
    const r = await E.regenerate(st.mood);
    Object.assign(st, { tracks: r.tracks, geoLine: r.geoLine });
  }
  if (data === 'again' || data === 'show' || data === 'all') {
    const { text, ...rest } = playlistMessage(st, lang, { all: data === 'all' });
    return send(chatId, text, rest);
  }
}

// One update at a time: the chrome.storage stand-in is shared.
async function handle(update) {
  const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  if (chatId == null) return;
  useStore(await storeFor(chatId));
  try {
    if (update.message) await onMessage(update.message);
    else if (update.callback_query) await onCallback(update.callback_query);
  } catch (err) {
    console.error('update failed', err);
    await send(chatId, 'Qualcosa è andato storto. Riprova tra poco.').catch(() => {});
  } finally {
    await saveStore(chatId).catch((e) => console.error('save failed', e));
  }
}

/** Commands and the texts Telegram shows on the bot's profile. */
async function setupProfile() {
  await E.setLanguage('it');
  await call('setMyCommands', {
    commands: [
      { command: 'umore', description: 'Come stai, davvero?' },
      { command: 'impostazioni', description: 'Collezione e zona' },
      { command: 'zona', description: 'Zona della musica: /zona Pesaro' },
      { command: 'dati', description: 'Le tue cose' },
      { command: 'cancella', description: 'Cancella tutto quello che il bot ha su di te' },
      { command: 'aiuto', description: 'Se hai bisogno di parlare' },
    ],
    language_code: 'it',
  });
  await call('setMyCommands', {
    commands: [
      { command: 'mood', description: 'How are you, really?' },
      { command: 'settings', description: 'Collection and zone' },
      { command: 'zone', description: 'Where the music comes from: /zone Tokyo' },
      { command: 'data', description: 'Your things' },
      { command: 'forget', description: 'Delete everything the bot has about you' },
      { command: 'help', description: 'If you need to talk' },
    ],
  });
  // The texts Telegram shows before «Start» and on the bot's profile.
  for (const [lang, code] of [['it', 'it'], ['en', undefined]]) {
    await call('setMyDescription', { description: DESCRIPTION[lang], ...(code ? { language_code: code } : {}) });
    await call('setMyShortDescription', { short_description: SHORT[lang], ...(code ? { language_code: code } : {}) });
  }
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const [mode, a, b] = process.argv.slice(2);
  if (mode === '--update') {
    // Webhook: one update, then exit (the PHP page starts one process per update).
    const raw = await readStdin();
    const update = JSON.parse(raw || '{}');
    await E.setLanguage('it');
    await handle(update);
    return;
  }
  if (mode === '--set-webhook') {
    if (!/^https:\/\//.test(a || '') || !b) throw new Error('uso: --set-webhook <https url> <secret>');
    await setupProfile();
    const ok = await call('setWebhook', { url: a, secret_token: b, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false, max_connections: 4 });
    console.log('setWebhook:', ok, JSON.stringify(await call('getWebhookInfo', {})));
    return;
  }
  if (mode === '--delete-webhook') {
    console.log('deleteWebhook:', await call('deleteWebhook', {}));
    return;
  }
  await setupProfile();
  // Long polling and a webhook exclude each other: polling needs none set.
  await call('deleteWebhook', {});
  const me = await call('getMe', {});
  console.log(`Auscultrix su Telegram: @${me?.username} in ascolto`);
  let offset = 0;
  for (;;) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
      for (const u of updates || []) {
        offset = u.update_id + 1;
        await handle(u);
      }
    } catch (err) {
      console.warn('polling', err?.message || err);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
export { handle, setupProfile, call };

/**
 * Auscultrix as an Alexa skill (custom skill, HTTPS endpoint on server.mjs).
 *
 *   «Come stai, davvero?» → the person answers (a panel label or own words)
 *   → the engine's reading (lib/mood.js, local prior, safety check)
 *   → «Vuoi un paesaggio sonoro o della musica?»
 *   → soundscape: the panel's generative soundscape recorded with the panel's
 *     default settings (tools/alexa/render.html), served from /audio/
 *   → music: the extension's playlist from its own library ("Le solite care"),
 *     played on the owner's Echo through Spotify Connect (spotify.mjs)
 *
 * In a crisis the help numbers come first and nothing plays by itself.
 * What the person says is used for the answer and never stored.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useStore } from '../telegram/chrome-shim.mjs';
import * as E from '../telegram/engine.mjs';
import { analyzeMoodHeuristic } from '../../lib/mood.js';
import { applyUserPrior, recordMoodEntry } from '../../lib/user-model.js';
import { CHIPS } from '../../tools/alexa/chips.mjs';
import { persistableMood } from '../../lib/data-inventory.js';
import { playOnEcho, spotifyConfigured } from './spotify.mjs';

const STATE = process.env.AUSCULTRIX_STATE_DIR || join(process.cwd(), 'bot', 'telegram', 'state');
const PUBLIC = (process.env.PUBLIC_BASE_URL || 'https://bot.echoclips.com').replace(/\/$/, '');

// ---------- per-user storage (same keys as the extension, plus the player state)
const fileFor = (userId) => join(STATE, `alexa-${createHash('sha256').update(String(userId)).digest('hex').slice(0, 32)}.json`);
async function loadUser(userId) {
  try { return JSON.parse(await readFile(fileFor(userId), 'utf8')); } catch { return {}; }
}
async function saveUser(userId, obj) {
  await mkdir(STATE, { recursive: true });
  await writeFile(fileFor(userId), JSON.stringify(obj));
}

// ---------- speech helpers
const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const noEmoji = (s) => String(s).replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').replace(/\s+/g, ' ').trim();
const ssml = (...parts) => `<speak>${parts.filter(Boolean).map(xml).join(' <break time="400ms"/> ')}</speak>`;

function reply({ say, reprompt, end = false, directives = [], attributes, card }) {
  const response = { shouldEndSession: end };
  if (say) response.outputSpeech = { type: 'SSML', ssml: say };
  if (reprompt) response.reprompt = { outputSpeech: { type: 'SSML', ssml: reprompt } };
  if (directives.length) response.directives = directives;
  if (card) response.card = { type: 'Simple', title: card.title, content: card.content };
  if (end && !say) delete response.shouldEndSession; // AudioPlayer events: no shouldEndSession
  return { version: '1.0', sessionAttributes: attributes || {}, response };
}

const play = (url, token, { behavior = 'REPLACE_ALL', offsetMs = 0, previous, title, subtitle } = {}) => ({
  type: 'AudioPlayer.Play',
  playBehavior: behavior,
  audioItem: {
    stream: { url, token, offsetInMilliseconds: offsetMs, ...(previous ? { expectedPreviousToken: previous } : {}) },
    ...(title ? { metadata: { title, subtitle: subtitle || 'Auscultrix' } } : {}),
  },
});
const stopAudio = { type: 'AudioPlayer.Stop' };

// ---------- mood
const plain = (s) => noEmoji(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, "'").trim();
const CHIP_MOODS = CHIPS.map((c) => ({ ...c, mood: analyzeMoodHeuristic({ input: c.it, energy: c.energy / 100 }) }));

/** The panel's label the words correspond to, if any (also «sono stanca», «mi sento motivato»). */
export function chipFor(words) {
  const w = plain(words).replace(/^(sto|sono|mi sento|oggi|io)\s+/, '').replace(/^(un po'?|abbastanza|molto)\s+/, '');
  const forms = {
    great: ['alla grande', 'sto alla grande', 'benissimo'],
    low: ["un po' giu", 'giu', 'un po giu'],
    anxious: ['ansioso', 'ansiosa', 'in ansia'],
    tired: ['stanco', 'stanca'],
    motivated: ['motivato', 'motivata'],
    relaxed: ['rilassato', 'rilassata'],
  };
  for (const c of CHIPS) if (forms[c.id].includes(w) || plain(c.it) === plain(words)) return c;
  return null;
}

/** The recorded soundscape closest to this reading (exact for the panel's labels). */
export function soundscapeFor(mood, chip) {
  if (chip) return chip.id;
  let best = CHIP_MOODS[0];
  let bestD = Infinity;
  for (const c of CHIP_MOODS) {
    const d = (c.mood.valence - mood.valence) ** 2 + (c.mood.energy - mood.energy) ** 2;
    if (d < bestD) { bestD = d; best = c; }
  }
  return best.id;
}

async function readMood(words, labelId) {
  const chip = (labelId && CHIPS.find((c) => c.id === labelId)) || chipFor(words);
  const input = chip ? chip.it : words;
  const energyPct = chip ? chip.energy : 50; // the panel's slider starts at 50
  let mood = analyzeMoodHeuristic({ input, energy: energyPct / 100 });
  mood = await applyUserPrior(mood);
  const level = E.assessLevel(words);
  return { mood, level, chip };
}

const keepMood = (m) => persistableMood(m); // numbers and tags only, never the words

// ---------- texts (Italian; the skill is published for it-IT)
const T = {
  ask: 'Come stai, davvero?',
  askHint: "Puoi dirmi: sto alla grande, un po' giù, ansioso, stanco, motivato o rilassato. Oppure dimmelo con parole tue.",
  choose: 'Vuoi un paesaggio sonoro o della musica?',
  chooseHint: 'Dimmi: paesaggio sonoro, oppure musica.',
  soundscape: 'Ecco il tuo paesaggio sonoro. Dura venti minuti: parte vicino a come stai e poi si sposta piano. Per fermarlo, dì: Alexa, stop.',
  music: (n) => `Ecco la tua musica su Spotify: ${n} brani dalla tua libreria. Si parte vicino a come stai e poi si sale piano. Per cambiare brano, dì: Alexa, avanti.`,
  noMusic: 'La musica non è disponibile in questo momento. Intanto ti propongo il paesaggio sonoro.',
  noEcho: 'Non trovo il tuo Echo tra i dispositivi di Spotify. Dì una volta: Alexa, riproduci Spotify, poi riprova. Intanto ti propongo il paesaggio sonoro.',
  crisisMusic: 'Quando vuoi, sono qui. Vuoi un paesaggio sonoro o della musica?',
  bye: 'A presto.',
  forget: 'Fatto: ho cancellato tutto quello che avevo su di te.',
  help: 'Ti chiedo come stai, poi ti faccio ascoltare un paesaggio sonoro o della musica vicina a come ti senti. Puoi anche chiedermi: cosa ricordi di me, oppure: cancella i miei dati. Se stai male, dimmi: ho bisogno di aiuto.',
  fallback: 'Non ho capito bene.',
};

// In a crisis, for the ear: no links, phone numbers read digit by digit.
const CRISIS_SSML = '<speak>Non sei da solo, in questo momento. <break time="400ms"/> '
  + 'Quello che mi hai detto conta. Parlarne adesso con una persona vera può aiutare, e puoi restare anonimo. <break time="400ms"/> '
  + 'Puoi chiamare Telefono Amico, allo <say-as interpret-as="telephone">02 2327 2327</say-as>. '
  + 'In emergenza, il <say-as interpret-as="digits">112</say-as>. <break time="600ms"/> '
  + 'Ti ho mandato i numeri anche nell\'app Alexa. Quando vuoi, posso farti ascoltare un paesaggio sonoro o della musica: basta chiederlo.</speak>';

// ---------- handlers
async function onLaunch() {
  return reply({ say: ssml(T.ask), reprompt: ssml(T.askHint), attributes: { step: 'mood' } });
}

async function onMood(words, attrs, labelId) {
  if (!words) return reply({ say: ssml(T.fallback, T.askHint), reprompt: ssml(T.askHint), attributes: { step: 'mood' } });
  const { mood, level, chip } = await readMood(words, labelId);
  const attributes = { step: 'choice', mood: keepMood(mood), chip: chip?.id || null, level };
  const card = E.safetyCard(level);
  const [a, b] = E.insight(mood, level);
  if (level === 'crisis') {
    // Help first, the same numbers as the panel (lib/safety.js), said for the ear.
    return reply({
      say: CRISIS_SSML,
      reprompt: ssml('Quando vuoi, sono qui.'),
      attributes,
      card: { title: 'Se hai bisogno di parlare', content: card },
    });
  }
  return reply({
    say: ssml(...(card ? card.split('\n') : []), a, b, T.choose),
    reprompt: ssml(T.chooseHint),
    attributes,
    ...(card ? { card: { title: 'Auscultrix', content: card } } : {}),
  });
}

async function startSoundscape(mood, chipId, user) {
  const id = soundscapeFor(mood, chipId ? CHIPS.find((c) => c.id === chipId) : null);
  await recordMoodEntry(mood, { activity: 'soundscape' }).catch(() => {});
  user.player = { kind: 'soundscape', id, token: `ss:${id}:${Date.now()}` };
  return reply({
    say: ssml(T.soundscape),
    end: true,
    directives: [play(`${PUBLIC}/audio/${id}.mp3`, user.player.token, { title: 'Paesaggio sonoro' })],
  });
}

async function startMusic(mood, user) {
  let result = null;
  let reason = '';
  let tracks = [];
  if (spotifyConfigured()) {
    try {
      // The extension's own library: "Le solite care" (liked songs + curated corpus).
      await E.setCatalog(E.MUSIC_CATALOG_KNOWN);
      tracks = (await E.regenerate(mood)).tracks;
      result = await playOnEcho(tracks);
    } catch (err) {
      reason = err.reason || '';
      console.warn('spotify', err.message);
    }
  }
  if (!result) {
    const r = await startSoundscape(mood, null, user);
    r.response.outputSpeech.ssml = ssml(reason === 'NO_DEVICE' ? T.noEcho : T.noMusic, T.soundscape);
    return r;
  }
  await recordMoodEntry(mood, { activity: 'music' }).catch(() => {});
  user.player = null; // Spotify plays it; Alexa's own player stays free
  return reply({
    say: ssml(T.music(result.played)),
    end: true,
    card: { title: 'Auscultrix · musica', content: tracks.map((t, i) => `${i + 1}. ${t.title} · ${t.artist}`).join('\n') },
  });
}

async function onChoice(choice, attrs, user) {
  if (!attrs?.mood) return onLaunch();
  const c = plain(choice || '');
  const wantsMusic = /music|canzon|bran/.test(c);
  const wantsSoundscape = /paesagg|suon|ambient/.test(c);
  if (!wantsMusic && !wantsSoundscape) {
    return reply({ say: ssml(T.fallback, T.chooseHint), reprompt: ssml(T.chooseHint), attributes: attrs });
  }
  return wantsMusic ? startMusic(attrs.mood, user) : startSoundscape(attrs.mood, attrs.chip, user);
}

function resume(user, offsetMs) {
  const p = user.player;
  if (!p) return null;
  return play(`${PUBLIC}/audio/${p.id}.mp3`, p.token, { offsetMs, title: 'Paesaggio sonoro' });
}

async function onAudioEvent(type, req, user) {
  const p = user.player;
  if (type === 'AudioPlayer.PlaybackStopped' && p && req.token === p.token) {
    p.offsetMs = req.offsetInMilliseconds || 0;
  }
  return { version: '1.0', response: {} };
}

async function onIntent(name, req, attrs, user, context) {
  const slots = req.intent?.slots || {};
  const slot = (n) => slots[n]?.value || '';
  const audioOffset = context?.AudioPlayer?.offsetInMilliseconds || user.player?.offsetMs || 0;
  switch (name) {
    case 'MoodIntent': return onMood(slot('feeling'), attrs);
    case 'LabelIntent': {
      // The id Alexa resolved for the label (MoodLabel values carry the panel's ids).
      const res = slots.label?.resolutions?.resolutionsPerAuthority?.find((r) => r.status?.code === 'ER_SUCCESS_MATCH');
      return onMood(slot('label'), attrs, res?.values?.[0]?.value?.id);
    }
    case 'ChoiceIntent': return onChoice(slot('choice'), attrs, user);
    case 'DataIntent': return reply({ say: ssml(await E.userModelSummary('it')), attributes: attrs, reprompt: attrs.step ? ssml(attrs.step === 'choice' ? T.chooseHint : T.askHint) : undefined });
    case 'ForgetIntent':
      await E.forgetEverything();
      user.__forget = true;
      return reply({ say: ssml(T.forget), end: true });
    case 'SupportIntent':
      return reply({ say: CRISIS_SSML, end: true, card: { title: 'Se hai bisogno di parlare', content: E.safetyCard('crisis') } });
    case 'AMAZON.HelpIntent':
      return reply({ say: ssml(T.help, attrs.step === 'choice' ? T.choose : T.ask), reprompt: ssml(attrs.step === 'choice' ? T.chooseHint : T.askHint), attributes: attrs.step ? attrs : { step: 'mood' } });
    case 'AMAZON.PauseIntent':
      return reply({ end: true, directives: [stopAudio] });
    case 'AMAZON.ResumeIntent': {
      const d = resume(user, audioOffset);
      return d ? reply({ end: true, directives: [d] }) : onLaunch();
    }
    case 'AMAZON.NextIntent':
      return reply({ say: ssml('Il paesaggio sonoro è un brano unico: non c\'è un brano successivo.'), end: true });
    case 'AMAZON.StopIntent':
    case 'AMAZON.CancelIntent':
      return reply({ say: ssml(T.bye), end: true, directives: [stopAudio] });
    case 'AMAZON.FallbackIntent':
    default: {
      const step = attrs.step || 'mood';
      return reply({ say: ssml(T.fallback, step === 'choice' ? T.chooseHint : T.askHint), reprompt: ssml(step === 'choice' ? T.chooseHint : T.askHint), attributes: { ...attrs, step } });
    }
  }
}

/** Handles one Alexa request body (already verified). */
export async function handleAlexa(body) {
  const req = body?.request || {};
  const userId = body?.context?.System?.user?.userId || body?.session?.user?.userId || 'anonymous';
  const attrs = body?.session?.attributes || {};
  await E.setLanguage(String(req.locale || 'it-IT').startsWith('en') ? 'en' : 'it');
  const saved = await loadUser(userId);
  const store = new Map(Object.entries(saved.store || {}));
  useStore(store);
  const user = { player: saved.player || null };
  let out;
  switch (req.type) {
    case 'LaunchRequest': out = await onLaunch(); break;
    case 'IntentRequest': out = await onIntent(req.intent?.name, req, attrs, user, body.context); break;
    case 'SessionEndedRequest': out = { version: '1.0', response: {} }; break;
    default:
      if (String(req.type).startsWith('AudioPlayer.')) out = await onAudioEvent(req.type, req, user);
      else if (req.type === 'PlaybackController.PauseCommandIssued') out = { version: '1.0', response: { directives: [stopAudio] } };
      else if (req.type === 'PlaybackController.PlayCommandIssued') {
        const d = resume(user, body.context?.AudioPlayer?.offsetInMilliseconds || 0);
        out = { version: '1.0', response: d ? { directives: [d] } : {} };
      } else out = { version: '1.0', response: {} };
  }
  if (user.__forget) await rm(fileFor(userId), { force: true });
  else await saveUser(userId, { store: Object.fromEntries(store), player: user.player });
  return out;
}

/**
 * The side panel's session logic (sidepanel.js: loadLibrary, rebuildTrackPool,
 * startSession, buildSessionPlaylist, showInsight) on top of the same lib/
 * modules and the same data/. Nothing here re-implements the engine: it only
 * calls it in the same order with the same options.
 */
import './chrome-shim.mjs';
import { analyzeMoodHeuristic } from '../../lib/mood.js';
import { assessSafety, SUPPORT } from '../../lib/safety.js';
import { generatePlaylist } from '../../lib/playlist.js';
import { generateBandcampPlaylist } from '../../lib/bandcamp-select.js';
import { bandcampYoutubeTracks, hydrateEmergenteCatalog } from '../../lib/bandcamp-youtube-corpus.js';
import { PLAYBACK_PROVIDERS } from '../../lib/playback-providers.js';
import { loadLocaleCatalogs, setUiLanguageOverride, t, uiLocale } from '../../lib/i18n.js';
import { loadLibrarySeed } from '../../lib/library-seed.js';
import {
  loadLikedSongsLibrary,
  mergeCuratorWithLikedSongs,
  mergeSeedMirFeatures,
} from '../../lib/liked-songs-library.js';
import { mergeKnownLibrary } from '../../lib/musictherapy-corpus.js';
import { applyLyricFeaturesToPool, loadLyricsCache } from '../../lib/lyrics.js';
import { applyUserPrior, clearUserModel, recordMoodEntry, userModelSummary } from '../../lib/user-model.js';
import {
  GEO_DEFAULT,
  GEO_STORAGE_KEY,
  GEO_ZONES,
  musicGeoStatusLine,
  normalizeMusicGeoZone,
} from '../../lib/music-geo.js';
import {
  MUSIC_CATALOG_DEFAULT,
  MUSIC_CATALOG_EMERGING,
  MUSIC_CATALOG_KEY,
  MUSIC_CATALOG_KNOWN,
  normalizeMusicCatalogMode,
} from '../../lib/music-catalog.js';

const RECOMMENDED_HISTORY_KEY = 'recommendedHistoryV1';
const RECOMMENDED_HISTORY_MAX = 400;

/** Mood labels of the panel (sidepanel.html .mood-chip): i18n key → energy %. */
export const CHIPS = [
  ['moodChipGreat', 100],
  ['moodChipLow', 35],
  ['moodChipAnxious', 55],
  ['moodChipTired', 20],
  ['moodChipMotivated', 80],
  ['moodChipRelaxed', 30],
];

let knownCurator = null;

/** Same pool as rebuildTrackPool() on a fresh install (no Spotify sync). */
async function trackPool(catalogMode) {
  let pool;
  if (catalogMode === MUSIC_CATALOG_KNOWN) {
    if (!knownCurator) {
      const liked = await loadLikedSongsLibrary();
      let curator = mergeCuratorWithLikedSongs([], liked);
      const seed = await loadLibrarySeed();
      curator = mergeSeedMirFeatures(curator, seed.tracks).tracks;
      knownCurator = curator;
    }
    pool = mergeKnownLibrary(knownCurator);
  } else {
    await hydrateEmergenteCatalog();
    pool = bandcampYoutubeTracks();
  }
  return applyLyricFeaturesToPool(pool, await loadLyricsCache());
}

export async function setLanguage(lang) {
  await loadLocaleCatalogs();
  setUiLanguageOverride(lang === 'en' ? 'en' : 'it');
}

export async function settings() {
  const data = await chrome.storage.local.get([GEO_STORAGE_KEY, MUSIC_CATALOG_KEY]);
  return {
    zone: data[GEO_STORAGE_KEY] ? normalizeMusicGeoZone(data[GEO_STORAGE_KEY]) : GEO_DEFAULT,
    catalog: normalizeMusicCatalogMode(data[MUSIC_CATALOG_KEY] ?? MUSIC_CATALOG_DEFAULT),
  };
}

export async function setCatalog(mode) {
  await chrome.storage.local.set({ [MUSIC_CATALOG_KEY]: normalizeMusicCatalogMode(mode) });
}

/** Finds a zone (world, country, region, province, city) by its Italian/English name. */
export function findZone(query) {
  const q = String(query || '').trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!q) return null;
  if (['mondo', 'world', 'ovunque'].includes(q)) return GEO_ZONES.find((z) => z.id === 'world');
  const plain = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const rank = { city: 0, province: 1, region: 2, country: 3 };
  const hits = GEO_ZONES.filter((z) =>
    plain(z.labelIt) === q || plain(z.labelEn) === q || (z.aliases || []).some((a) => plain(a) === q));
  hits.sort((a, b) => (rank[a.id.split(':')[0]] ?? 9) - (rank[b.id.split(':')[0]] ?? 9));
  return hits[0] || null;
}

export async function setZone(zoneId) {
  await chrome.storage.local.set({ [GEO_STORAGE_KEY]: normalizeMusicGeoZone(zoneId), musicGeoUserChosen: true });
}

export function zoneLabel(zoneId) {
  const z = GEO_ZONES.find((x) => x.id === zoneId);
  if (!z) return zoneId;
  return uiLocale() === 'en' ? z.labelEn : z.labelIt;
}

/** startSession(): analysis, local prior, safety, playlist. `input` is never stored. */
export async function startSession({ input, energyPct }) {
  const energy = Math.max(0, Math.min(100, Number(energyPct ?? 50))) / 100;
  let mood = analyzeMoodHeuristic({ input: input || t('moodNeutralDefault') || 'neutral', energy });
  mood = await applyUserPrior(mood);
  const level = assessSafety(String(input || '')).level;
  await recordMoodEntry(mood, { activity: 'music' }).catch(() => {});
  const generated = await buildPlaylist(mood);
  return { mood, level, ...generated };
}

/** regenerateAllMediaNow(): same mood, new path (novelty memory). */
export async function regenerate(mood) {
  return buildPlaylist(mood);
}

async function buildPlaylist(mood) {
  const { zone, catalog } = await settings();
  const tracks = await trackPool(catalog);
  const data = await chrome.storage.local.get([RECOMMENDED_HISTORY_KEY]);
  let history = Array.isArray(data[RECOMMENDED_HISTORY_KEY]) ? data[RECOMMENDED_HISTORY_KEY] : [];
  const opts = {
    size: 40,
    sessionSeed: Date.now(),
    recentlyRecommendedTrackIds: history.slice(-RECOMMENDED_HISTORY_MAX),
    musicGeoZone: zone,
    uiLocale: uiLocale(),
    kidsMode: !!mood?.kidsMode,
    listenerAge: mood?.listenerAge ?? null,
    ageBand: mood?.ageBand || 'adult',
    avoidNeighborhood: [],
  };
  const generated = catalog === MUSIC_CATALOG_EMERGING
    ? generateBandcampPlaylist(tracks, mood, opts)
    : generatePlaylist(tracks, mood, opts);
  // rememberRecommendations()
  const seen = new Set(history);
  for (const tr of generated.tracks || []) {
    if (tr?.id && !seen.has(tr.id)) { history.push(tr.id); seen.add(tr.id); }
  }
  if (history.length > RECOMMENDED_HISTORY_MAX) history = history.slice(-RECOMMENDED_HISTORY_MAX);
  await chrome.storage.local.set({ [RECOMMENDED_HISTORY_KEY]: history });
  const geoMatchCount = generated.geoFiltered
    ? (generated.geoMatchCount ?? generated.tracks?.length ?? 0)
    : null;
  return {
    tracks: generated.tracks || [],
    geoLine: musicGeoStatusLine(zone, uiLocale(), { matchCount: geoMatchCount }),
    catalog,
    zone,
  };
}

export const assessLevel = (text) => assessSafety(String(text || '')).level;

/** showInsight(): in a crisis, no talk of energy or playlists. */
export function insight(mood, level) {
  if (level === 'crisis') return [t('safetyInsightCrisis'), t('safetyInsightCrisisNext')];
  return [mood.motivationInsight || '', mood.musicTherapyDirection || ''];
}

/** renderSafety(): the help card, same numbers and texts. */
export function safetyCard(level) {
  if (level === 'none') return null;
  const label = (e) => (e.labelKey ? t(e.labelKey) : e.label) || e.label;
  const lines = [
    t(level === 'crisis' ? 'safetyCrisisTitle' : 'safetySubstanceTitle'),
    t(level === 'crisis' ? 'safetyCrisisBody' : 'safetySubstanceBody'),
  ];
  const calls = level === 'crisis'
    ? [SUPPORT.telefonoAmico, SUPPORT.emergency]
    : [SUPPORT.addictionIT, SUPPORT.telefonoAmico];
  for (const c of calls) lines.push(`${label(c)}: ${c.display}`);
  if (level === 'crisis') lines.push(`${t('supportIaspLabel')}: ${SUPPORT.iasp.href}`);
  return lines.filter(Boolean).join('\n');
}

/** Same link the extension opens for a track (YouTube video, or a search). */
export function trackUrl(track) {
  const u = new URL(PLAYBACK_PROVIDERS[0].buildUrl(track.artist || '', track.title || '', track));
  u.searchParams.delete('mute');
  u.searchParams.delete('autoplay');
  return u.href;
}

/** One YouTube queue for the whole session, so it plays on by itself. */
export function queueUrl(tracks) {
  const ids = [];
  for (const tr of tracks) {
    const m = String(tr?.youtubeVideoId || '').match(/[A-Za-z0-9_-]{11}/);
    if (m) ids.push(m[0]);
    if (ids.length >= 50) break;
  }
  return ids.length >= 2 ? `https://www.youtube.com/watch_videos?video_ids=${ids.join(',')}` : null;
}

export async function forgetEverything() {
  await clearUserModel();
  await chrome.storage.local.clear();
}

export { t, userModelSummary, MUSIC_CATALOG_EMERGING, MUSIC_CATALOG_KNOWN };

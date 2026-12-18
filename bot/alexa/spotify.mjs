/**
 * Music from Auscultrix's own library on an Echo, through Spotify Connect.
 *
 * The playlist is the extension's (engine.regenerate → lib/playlist.js on the
 * "Le solite care" collection). A skill cannot stream those tracks itself, so it
 * asks the owner's Spotify account to play them on the Echo
 * (Web API: PUT /v1/me/player/play with device_id). Needs Spotify Premium,
 * Spotify linked in the Alexa app, and these variables:
 *   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
 *     (scopes user-read-playback-state user-modify-playback-state;
 *      tools/alexa/spotify-auth.mjs creates the refresh token)
 *   SPOTIFY_DEVICE_NAME (optional) part of the Echo's name, e.g. «Echo»
 */
const ACCOUNTS = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';

let cached = { token: '', expires: 0 };
const idCache = new Map();

export function spotifyConfigured(env = process.env) {
  return !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET && env.SPOTIFY_REFRESH_TOKEN);
}

async function accessToken(env = process.env) {
  if (cached.token && cached.expires > Date.now() + 30_000) return cached.token;
  const res = await fetch(ACCOUNTS, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: env.SPOTIFY_REFRESH_TOKEN }),
    signal: AbortSignal.timeout(3000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`spotify token: ${json.error || res.status}`);
  cached = { token: json.access_token, expires: Date.now() + (json.expires_in || 3600) * 1000 };
  return cached.token;
}

async function api(path, { method = 'GET', body, query } = {}) {
  const token = await accessToken();
  const u = new URL(API + path);
  if (query) u.search = new URLSearchParams(query).toString();
  const res = await fetch(u, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(3000),
  });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(`spotify ${path}: ${json?.error?.message || res.status}`);
    err.status = res.status;
    err.reason = json?.error?.reason;
    throw err;
  }
  return json;
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/** spotify:track:… for a library track: its own id, or a search by artist and title. */
export async function trackUri(track) {
  const own = track.spotifyId || (SPOTIFY_ID.test(track.id || '') ? track.id : '');
  if (own) return `spotify:track:${own}`;
  const key = `${track.artist}|${track.title}`.toLowerCase();
  if (idCache.has(key)) return idCache.get(key);
  const clean = (s) => String(s || '').replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/["]/g, '').trim();
  let uri = null;
  try {
    const r = await api('/search', { query: { q: `track:${clean(track.title)} artist:${clean(track.artist)}`, type: 'track', limit: '1', market: 'IT' } });
    uri = r?.tracks?.items?.[0]?.uri || null;
  } catch { uri = null; }
  idCache.set(key, uri);
  return uri;
}

/** The Echo to play on: by name if set, else the first smart speaker Spotify sees. */
export async function findEcho(nameHint = process.env.SPOTIFY_DEVICE_NAME) {
  const r = await api('/me/player/devices');
  const devices = r?.devices || [];
  const hint = String(nameHint || '').toLowerCase();
  return (hint && devices.find((d) => d.name.toLowerCase().includes(hint)))
    || devices.find((d) => /echo|alexa/i.test(d.name))
    || devices.find((d) => d.type === 'Speaker')
    || null;
}

/**
 * Starts the playlist on the Echo, in the engine's order.
 * @returns {Promise<{played:number, skipped:number, device:string}>}
 */
export async function playOnEcho(tracks) {
  const uris = [];
  let skipped = 0;
  const resolved = await Promise.all(tracks.map((t) => trackUri(t).catch(() => null)));
  for (const u of resolved) { if (u) uris.push(u); else skipped += 1; }
  if (!uris.length) throw Object.assign(new Error('no tracks on Spotify'), { reason: 'NO_TRACKS' });
  const device = await findEcho();
  if (!device) throw Object.assign(new Error('no Echo among Spotify devices'), { reason: 'NO_DEVICE' });
  // An idle Echo is listed but refuses /play with 404 until playback is
  // transferred to it: wake it first, then start the playlist.
  const wake = async () => {
    await api('/me/player', { method: 'PUT', body: { device_ids: [device.id], play: false } }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
  };
  if (!device.is_active) await wake();
  await api('/me/player/shuffle', { method: 'PUT', query: { state: 'false', device_id: device.id } }).catch(() => {});
  const body = { uris: uris.slice(0, 100) };
  try {
    await api('/me/player/play', { method: 'PUT', query: { device_id: device.id }, body });
  } catch (err) {
    if (err.status !== 404) throw err;
    await wake();
    await api('/me/player/play', { method: 'PUT', query: { device_id: device.id }, body });
  }
  return { played: uris.length, skipped, device: device.name };
}

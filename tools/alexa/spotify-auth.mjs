#!/usr/bin/env node
/**
 * One-time link between the Alexa skill and the owner's Spotify account.
 * Asks only for: user-read-playback-state user-modify-playback-state
 * (see devices, start playback). Reads the app's id and secret from
 * bot/alexa/.spotify-client-id and bot/alexa/.spotify-client-secret,
 * opens the Spotify consent page, and saves the refresh token in
 * bot/alexa/.spotify-refresh-token (all three are git-ignored).
 * The Spotify app needs this Redirect URI: http://127.0.0.1:8888/callback
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bot', 'alexa');
const read = (n) => readFileSync(join(DIR, n), 'utf8').trim();
const CLIENT_ID = read('.spotify-client-id');
const CLIENT_SECRET = read('.spotify-client-secret');
const REDIRECT = 'http://127.0.0.1:8888/callback';
const SCOPES = 'user-read-playback-state user-modify-playback-state';
const state = randomBytes(16).toString('hex');

const auth = new URL('https://accounts.spotify.com/authorize');
auth.search = new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES, state }).toString();

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
  if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) {
    res.writeHead(400).end('Autorizzazione non valida.');
    return;
  }
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: REDIRECT }),
  });
  const j = await r.json();
  if (!j.refresh_token) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('Spotify non ha dato il permesso: ' + (j.error_description || j.error || r.status));
    console.error('errore', j.error || r.status);
    server.close();
    return;
  }
  const f = join(DIR, '.spotify-refresh-token');
  writeFileSync(f, j.refresh_token + '\n');
  chmodSync(f, 0o600);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>Fatto: Auscultrix può far partire la musica sul tuo Echo. Puoi chiudere questa pagina.</p>');
  console.log('refresh token salvato in bot/alexa/.spotify-refresh-token');
  server.close();
});
server.listen(8888, '127.0.0.1', () => {
  console.log('Apro la pagina di consenso di Spotify…');
  execFile('open', [auth.toString()]);
});

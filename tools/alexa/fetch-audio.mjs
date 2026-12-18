#!/usr/bin/env node
/**
 * Downloads the recorded soundscapes the Alexa skill plays into alexa/audio/,
 * from the GitHub release named in alexa/audio-manifest.json, and checks each
 * file against its SHA-256. Used as the build step on Render.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'alexa', 'audio-manifest.json'), 'utf8'));
const OUT = join(ROOT, 'alexa', 'audio');
mkdirSync(OUT, { recursive: true });
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
for (const f of manifest.files) {
  const dest = join(OUT, f.name);
  if (existsSync(dest) && sha(readFileSync(dest)) === f.sha256) { console.log('ok', f.name); continue; }
  const res = await fetch(`${manifest.baseUrl}/${f.name}`);
  if (!res.ok) throw new Error(`${f.name}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha(buf) !== f.sha256) throw new Error(`${f.name}: checksum mismatch`);
  writeFileSync(dest, buf);
  console.log('downloaded', f.name, buf.length);
}

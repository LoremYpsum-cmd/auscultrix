#!/usr/bin/env node
/**
 * Builds docs/app/: the extension's side panel as a web page (GitHub Pages),
 * for iPhone and any browser. Same sidepanel.js, lib/ and data/ as the
 * extension, so the same mood gives the same engine and the same catalogue.
 *
 *   node tools/web/build.mjs
 *
 * _locales/ is copied as locales/ because Jekyll (GitHub Pages) skips folders
 * that start with an underscore; web-shim.js rewrites the path.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'docs', 'app');
const version = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')).version;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const copy = (from, to = from) => cpSync(join(ROOT, from), join(OUT, to), { recursive: true });

// Never on the web: credentials stubs and the Spotify sync (background only).
const SKIP_LIB = /^(spotify-|token-vault)/;
mkdirSync(join(OUT, 'lib'), { recursive: true });
for (const f of readdirSync(join(ROOT, 'lib'))) {
  if (!SKIP_LIB.test(f)) copy(join('lib', f));
}
copy('sidepanel.js');
copy('sidepanel.css');
copy('design-5.css');
copy('data/library-seed.json');
copy('data/liked-songs-library.json');
copy('_locales', 'locales');
copy('icons');
copy('assets/dream');

let html = readFileSync(join(ROOT, 'sidepanel.html'), 'utf8');
html = html.replace(
  '<title>Auscultrix</title>',
  [
    '<title>Auscultrix</title>',
    '  <meta name="apple-mobile-web-app-capable" content="yes" />',
    '  <meta name="apple-mobile-web-app-title" content="Auscultrix" />',
    '  <link rel="apple-touch-icon" href="icons/app_icon_128.png" />',
    '  <link rel="icon" href="icons/app_icon_128.png" />',
  ].join('\n'),
);
html = html.replace(
  '<script type="module" src="sidepanel.js"></script>',
  '<script src="web-shim.js"></script>\n  <script type="module" src="sidepanel.js"></script>',
);
writeFileSync(join(OUT, 'index.html'), html);
writeFileSync(
  join(OUT, 'web-shim.js'),
  readFileSync(join(ROOT, 'tools', 'web', 'web-shim.js'), 'utf8').replace('__VERSION__', version),
);
console.log(`docs/app built (Auscultrix ${version})`);

/*
 * Auscultrix web: the extension's own side panel (same sidepanel.js, same lib/,
 * same data/) running in a normal browser tab, e.g. Safari on iPhone.
 * This classic script loads before sidepanel.js and stands in for the chrome.*
 * APIs the panel uses. No background worker: the panel opens each track on
 * YouTube itself and moves on when the person taps the next one.
 *
 * Query parameters (used by the iPhone Shortcuts):
 *   mood=<chip text>   same as tapping that label in the panel
 *   energy=<0-100>     energy slider
 *   zone=<zone id>     publication zone, e.g. city:it-pesaro
 *   city=<name>        shortcut for zone=city:it-<name>
 *   catalog=known|emerging
 */
(function () {
  'use strict';
  const VERSION = '__VERSION__';
  const PREFIX = 'auscultrix:';

  function areaFor(store) {
    const read = (k) => {
      const raw = store.getItem(PREFIX + k);
      if (raw == null) return undefined;
      try { return JSON.parse(raw); } catch { return undefined; }
    };
    const allKeys = () => {
      const out = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith(PREFIX)) out.push(k.slice(PREFIX.length));
      }
      return out;
    };
    return {
      async get(keys) {
        const res = {};
        if (keys == null) {
          for (const k of allKeys()) res[k] = read(k);
        } else if (typeof keys === 'string') {
          const v = read(keys); if (v !== undefined) res[keys] = v;
        } else if (Array.isArray(keys)) {
          for (const k of keys) { const v = read(k); if (v !== undefined) res[k] = v; }
        } else if (typeof keys === 'object') {
          for (const [k, d] of Object.entries(keys)) { const v = read(k); res[k] = v === undefined ? d : v; }
        }
        return res;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj || {})) {
          try {
            if (v === undefined) store.removeItem(PREFIX + k);
            else store.setItem(PREFIX + k, JSON.stringify(v));
          } catch (err) {
            console.warn('storage full', k, err);
          }
        }
      },
      async remove(keys) {
        for (const k of [].concat(keys || [])) store.removeItem(PREFIX + k);
      },
      async clear() {
        for (const k of allKeys()) store.removeItem(PREFIX + k);
      },
    };
  }

  const listeners = [];
  const ok = (extra) => Promise.resolve({ ok: true, ...(extra || {}) });

  function openUrl(url) {
    // Safari on iPhone blocks window.open after an await: fall back to the same tab.
    // The session is saved, so coming back shows «Riprendi la sessione».
    const w = window.open(url, '_blank', 'noopener');
    if (!w) window.location.href = url;
  }

  let buildUrlFor = null;
  import('./lib/playback-providers.js').then((m) => {
    buildUrlFor = (track, providerId) => {
      const p = (m.PLAYBACK_PROVIDERS || []).find((x) => x.id === providerId) || m.PLAYBACK_PROVIDERS[0];
      return p.buildUrl(track.artist || '', track.title || '', track);
    };
  });

  async function sendMessage(msg) {
    switch (msg && msg.type) {
      case 'PLAY_TRACK': {
        if (!msg.track || !buildUrlFor) return { ok: false, error: 'player' };
        // In the extension a content script unmutes the player; on the web nobody
        // would, so the video opens with its sound on.
        const u = new URL(buildUrlFor(msg.track, msg.providerId));
        u.searchParams.delete('mute');
        const url = u.href;
        openUrl(url);
        return { ok: true, url, note: '' };
      }
      default:
        return ok();
    }
  }

  window.chrome = {
    runtime: {
      id: 'auscultrix-web',
      lastError: undefined,
      getURL: (p) => new URL(String(p).replace(/^\/?_locales\//, 'locales/'), document.baseURI).href,
      getManifest: () => ({ name: 'Auscultrix', version: VERSION }),
      getContexts: async () => [],
      sendMessage,
      onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} },
    },
    storage: {
      local: areaFor(window.localStorage),
      session: areaFor(window.sessionStorage),
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      create: async ({ url }) => { openUrl(url); return { id: 1 }; },
      get: async () => ({ id: 1 }),
      update: async () => ({ id: 1 }),
      query: async () => [],
    },
    windows: {
      getCurrent: async () => ({ id: 1 }),
      getLastFocused: async () => ({ id: 1 }),
      getAll: async () => [],
    },
    sidePanel: { open: async () => {}, setPanelBehavior: async () => {} },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
    tabCapture: { getMediaStreamId: (_o, cb) => cb && cb('') },
    i18n: { getMessage: () => '' },
  };
  document.documentElement.classList.add('auscultrix-web');

  // --- Parameters from the iPhone Shortcuts ---------------------------------
  const params = new URLSearchParams(location.search);
  const local = window.chrome.storage.local;
  const zone = params.get('zone') ||
    (params.get('city') ? 'city:it-' + params.get('city').trim().toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : '');
  const catalog = params.get('catalog');
  // Written before sidepanel.js reads its settings: same effect as choosing them in the panel.
  const pre = {};
  if (zone) { pre.musicGeoZone = zone; pre.musicGeoUserChosen = true; }
  if (catalog === 'known' || catalog === 'emerging') pre.musicCatalogMode = catalog;
  if (Object.keys(pre).length) local.set(pre);

  const mood = params.get('mood');
  const energy = params.get('energy');
  if (mood || energy) {
    // After init, press the matching label exactly as a person would.
    const t0 = Date.now();
    const timer = setInterval(() => {
      const ready = performance.getEntriesByName('auscultrix:ready').length > 0;
      if (!ready && Date.now() - t0 < 20000) return;
      clearInterval(timer);
      const norm = (s) => String(s || '').replace(/[‘’']/g, "'").trim().toLowerCase();
      const chip = mood && [...document.querySelectorAll('.mood-chip')]
        .find((b) => norm(b.textContent) === norm(mood));
      if (chip) chip.click();
      else if (mood) {
        const input = document.getElementById('mood-input');
        if (input) { input.value = mood; input.dispatchEvent(new Event('input', { bubbles: true })); }
      }
      if (energy != null && energy !== '') {
        const s = document.getElementById('energy-slider');
        if (s) { s.value = String(energy); s.dispatchEvent(new Event('input', { bubbles: true })); }
      }
      history.replaceState(null, '', location.pathname);
    }, 150);
  }
})();

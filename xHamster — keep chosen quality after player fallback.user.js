// ==UserScript==
// @name         xHamster - keep chosen quality after player fallback
// @namespace    https://local/xhamster-quality-restore
// @version      1.1.0
// @author       torokoshka
// @license      GPL-3.0
// @description  xplayer re-creates its source controller on stream errors (e.g. seeking outside the buffered range) and starts it at 720p. This restores the quality you actually selected: "auto" returns to adaptive, a manual pick returns to that exact quality.
// @match        https://xhamster.com/*
// @match        https://*.xhamster.com/*
// @match        https://xhamster.desi/*
// @match        https://*.xhamster.desi/*
// @match        https://xhamster2.com/*
// @match        https://*.xhamster2.com/*
// @run-at       document-start
// @grant        none
// @downloadURL  https://github.com/soredake/userscripts/raw/main/xHamster%20%E2%80%94%20keep%20chosen%20quality%20after%20player%20fallback.user.js
// @updateURL    https://github.com/soredake/userscripts/raw/main/xHamster%20%E2%80%94%20keep%20chosen%20quality%20after%20player%20fallback.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ----------------------------- tunables ---------------------------------
  const DEBUG = false;               // true -> console logs with [xh-quality]
  const TICK_MS = 500;               // monitor interval
  const NEW_CONTROLLER_DELAY = 800;  // ms to wait after a fallback controller is ready
  const MISMATCH_GRACE = 1500;       // ms a manual quality may lag behind the switch
  const STABLE_RESET = 15000;        // ms of correct quality before retry backoff resets
  // ------------------------------------------------------------------------

  // Numeric ids from xplayer's eO event map.
  const EV = {
    FALLBACK: 106,          // PLAYER_FALLBACK_SOURCE
    USER_SET_QUALITY: 117,  // PLAYER_SET_QUALITY -> persisted setting
  };

  const log = (...a) => { if (DEBUG) console.log('[xh-quality]', ...a); };

  let player = null;        // window.xplayer instance we are bound to
  let core = null;          // player.core
  let ctrl = null;          // last seen core.sourceController
  let desired = 'auto';     // user's preference: 'auto' or e.g. '1080p'
  let needRestore = true;   // restore scheduled
  let restoreAt = 0;        // earliest time for the next restore attempt
  let mismatchSince = 0;    // when current quality stopped matching a manual pick
  let lastApply = 0;        // last time we changed a level
  let attempts = 0;         // backoff counter (reset after STABLE_RESET)
  let stableSince = 0;
  let lastUserChange = 0;
  let lastEffective = null; // last concrete level seen while auto was active

  // ------------------------------ helpers ---------------------------------

  function rank(q) {
    const m = /(\d+)/.exec(String(q));
    return m ? +m[1] : 0;
  }

  function qualityList(c) {
    let list = null;
    try { list = c.getQualities && c.getQualities(); } catch (e) {}
    if (!list) list = c.qualities;
    if (!list) return [];
    const arr = Array.isArray(list) ? list.slice() : Object.keys(list);
    return arr.filter(q => q && q !== 'auto' && rank(q) > 0).map(String);
  }

  // Highest quality not above `want`; if none fits, the lowest available.
  function pickTarget(list, want) {
    if (!list.length) return null;
    if (list.includes(want)) return want;
    const sorted = list.slice().sort((a, b) => rank(b) - rank(a));
    return sorted.find(q => rank(q) <= rank(want)) || sorted[sorted.length - 1];
  }

  function currentName(c) {
    try {
      if (typeof c.getCurrentQuality === 'function') return c.getCurrentQuality();
    } catch (e) {}
    return c.currentQuality || null;
  }

  function hls(c) {
    return c && c.hls && Array.isArray(c.hls.levels) && c.hls.levels.length ? c.hls : null;
  }

  function levelName(c, level) {
    if (!level) return null;
    try {
      if (typeof c.getQualityName === 'function') return c.getQualityName(level);
    } catch (e) {}
    if (level.height) return `${level.height > level.width ? level.width : level.height}p`;
    return null;
  }

  function levelIndex(c, name) {
    const h = hls(c);
    if (!h || !name) return -1;
    for (let i = 0; i < h.levels.length; i++) {
      if (levelName(c, h.levels[i]) === name) return i;
    }
    return -1;
  }

  function readDesired(c) {
    try {
      const q = c && c.settings && c.settings.quality;
      if (typeof q === 'string' && q) return q;
    } catch (e) {}
    return 'auto';
  }

  function isAtTarget(c, q) {
    const h = hls(c);
    if (!h) return currentName(c) === q;
    if (h.autoLevelEnabled) return false;
    if (h.loadLevel >= 0 && levelName(c, h.levels[h.loadLevel]) === q) return true;
    if (h.currentLevel >= 0 && levelName(c, h.levels[h.currentLevel]) === q) return true;
    if (h.nextLevel >= 0 && levelName(c, h.levels[h.nextLevel]) === q) return true;
    return false;
  }

  function canApply(now) {
    const cooldown = Math.min(1000 * Math.pow(1.6, Math.max(0, attempts - 1)), 30000);
    return now - lastApply >= cooldown;
  }

  // Seed the factory so a freshly created fallback controller starts at the
  // right quality instead of the hard-coded 720p "auto" default.
  function syncFactory() {
    const f = core && core.sourceControllerFactory;
    if (!f || !f.options) return;
    const seed = desired === 'auto' ? lastEffective : desired;
    if (!seed || seed === 'auto') return;
    if (f.options.initialVideoQuality !== seed) {
      f.options.initialVideoQuality = seed;
      log('factory initialVideoQuality =', seed);
    }
  }

  function applyAuto(c) {
    const h = hls(c);
    if (!h) return false;
    const idx = levelIndex(c, lastEffective);
    if (idx >= 0) {
      try { h.nextAutoLevel = idx; } catch (e) {}
    }
    try { h.loadLevel = -1; } catch (e) { log('loadLevel failed', e); }
    try { h.nextLevel = -1; } catch (e) { log('nextLevel failed', e); }
    lastApply = Date.now();
    return !!h.autoLevelEnabled;
  }

  function applyManual(c, q) {
    try {
      if (core && typeof core.changeQuality === 'function') core.changeQuality(q);
      else if (typeof c.setQuality === 'function') c.setQuality(q);
      lastApply = Date.now();
      return true;
    } catch (e) {
      log('apply failed', e);
      return false;
    }
  }

  // --------------------------- event binding ------------------------------

  function bind(c) {
    if (!c || c.__xhqBound) return;
    c.__xhqBound = true;

    const onQuality = (q) => {
      if (typeof q !== 'string' || !q) return;
      lastUserChange = Date.now();
      desired = q;
      needRestore = true;
      restoreAt = Date.now() + (q === 'auto' ? 600 : 1200);
      mismatchSince = 0;
      stableSince = 0;
      syncFactory();
      log('user picked', q);
    };

    const onFallback = () => {
      needRestore = true;
      restoreAt = Date.now() + NEW_CONTROLLER_DELAY;
      mismatchSince = 0;
      log('fallback event');
    };

    try { c.on(EV.USER_SET_QUALITY, onQuality); } catch (e) {}
    try { c.on(EV.FALLBACK, onFallback); } catch (e) {}
  }

  // ------------------------------ monitor ---------------------------------

  function tickInner() {
    const p = window.xplayer;
    if (!p || !p.core) return;

    if (p !== player) {
      player = p;
      core = p.core;
      ctrl = null;
      desired = readDesired(core);
      needRestore = true;
      restoreAt = 0;
      mismatchSince = 0;
      stableSince = 0;
      lastApply = 0;
      attempts = 0;
      lastUserChange = 0;
      lastEffective = null;
      bind(core);
      log('bound player, desired =', desired);
    }

    const c = core.sourceController;
    if (!c) { ctrl = null; return; }
    const now = Date.now();

    if (c !== ctrl) {
      ctrl = c;
      needRestore = true;
      restoreAt = now + NEW_CONTROLLER_DELAY;
      mismatchSince = 0;
      stableSince = 0;
      log('new source controller');
    }

    const d = readDesired(core);
    if (d !== desired) {
      desired = d;
      needRestore = true;
      restoreAt = now + NEW_CONTROLLER_DELAY;
      mismatchSince = 0;
      stableSince = 0;
      log('desired changed to', d);
    }

    const h = hls(c);
    if (h && h.currentLevel >= 0) {
      const playing = levelName(c, h.levels[h.currentLevel]);
      if (playing) lastEffective = playing;
    }
    syncFactory();

    if (!c.ready) return;
    const list = qualityList(c);
    if (!list.length) return;

    // ---- auto -------------------------------------------------------------
    if (desired === 'auto') {
      if (!h) {
        // No adaptive support: settle on the highest available quality.
        const best = pickTarget(list, lastEffective || list[0]) || list[0];
        if (isAtTarget(c, best)) {
          needRestore = false;
          if (!stableSince) stableSince = now;
          if (now - stableSince > STABLE_RESET) attempts = 0;
          return;
        }
        stableSince = 0;
        if (needRestore && now >= restoreAt && canApply(now)) {
          attempts++;
          applyManual(c, best);
          needRestore = false;
        }
        return;
      }

      if (h.autoLevelEnabled) {
        needRestore = false;
        if (!stableSince) stableSince = now;
        if (now - stableSince > STABLE_RESET) attempts = 0;
        return;
      }

      stableSince = 0;

      // Player/HLS error recovery can silently pin a manual level; put auto back.
      if (!needRestore && now - lastUserChange > 3000) {
        needRestore = true;
        restoreAt = now;
        log('adaptive was pinned, restoring auto');
      }

      if (!needRestore || now < restoreAt || !canApply(now)) return;

      attempts++;
      applyAuto(c);
      if (hls(c) && hls(c).autoLevelEnabled) needRestore = false;
      else restoreAt = now + 1500;
      log('auto attempt', attempts);
      return;
    }

    // ---- manual -----------------------------------------------------------
    const target = pickTarget(list, desired);
    if (!target) return;

    if (isAtTarget(c, target)) {
      needRestore = false;
      mismatchSince = 0;
      if (!stableSince) stableSince = now;
      if (now - stableSince > STABLE_RESET) attempts = 0;
      return;
    }

    stableSince = 0;
    if (!mismatchSince) mismatchSince = now;

    const due = needRestore ? now >= restoreAt : now - mismatchSince >= MISMATCH_GRACE;
    if (!due || !canApply(now)) return;

    attempts++;
    applyManual(c, target);
    needRestore = false;
    mismatchSince = 0;
    log('manual attempt', target, 'attempt', attempts);
  }

  function tick() {
    try { tickInner(); } catch (e) { log('tick error', e); }
  }

  const timer = setInterval(tick, TICK_MS);
  // Do not keep a dead page alive.
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
})();

// ==UserScript==
// @name         Qwen Chat — Fix "older chats won't load on scroll"
// @namespace    local.qwen-scroll-fix
// @version      1.5.0
// @description  Auto-recovery when the chat.qwen.ai sidebar stops loading older chats when you scroll to the bottom. Detects the stall and re-triggers Qwen's own chat-list loading through minimal DOM events (no API calls, no UI hacks). Anti-loop cooldown prevents sidebar reload loops; scroll position is held across recovery (app resets it, we re-assert). Supports old and new (sidebar__list) mobile layouts. Console diagnostics for long-term testing.
// @author       torokoshka
// @license      GPL-3.0
// @match        https://chat.qwen.ai/*
// @run-at       document-idle
// @noframes
// @grant        none
// @downloadURL  https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20%E2%80%94%20Fix%20-older%20chats%20won%27t%20load%20on%20scroll-.user.js
// @updateURL    https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20%E2%80%94%20Fix%20-older%20chats%20won%27t%20load%20on%20scroll-.user.js
// ==/UserScript==

/*
 * HOW QWEN LOADS OLDER CHATS (reverse-engineered from qwen-chat-fe 0.3.54):
 *
 *   GET /api/v2/chats/?page=N&exclude_project=true   (60 items per page)
 *   ├─ page 1 on sidebar init → store `chats`, `currentChatPage`, ref prevChatListLength = 60
 *   └─ a sentinel <div> (class .list-folder-loading-skeleton) is rendered at the end of
 *      the list when prevChatListLength >= 60.
 *
 *   The sentinel runs an IntersectionObserver (viewport, threshold .1). While it is
 *   visible, a 1s interval calls onVisible = () => !chatListLoading && loadMoreChats().
 *   loadMoreChats() fetches page currentChatPage+1, dedupes by chat id, appends.
 *
 * WHY IT INTERMITTENTLY DIES:
 *
 *   1. Stale-closure bug: the 1s interval is created once per sentinel mount and
 *      captures the FIRST render's onVisible. If the sentinel remounts while a
 *      load-more is in flight (chatListLoading === true), the interval evaluates
 *      `!true` forever and never calls the loader again — the skeleton sits there
 *      and nothing loads until the sentinel happens to remount with loading=false.
 *   2. Startup race: two init paths share one module-level request counter. The
 *      auto-opened-last-chat path (`qd`, e.g. onSessionCreate / title-generated)
 *      can invalidate the sidebar init request AFTER it started; the sidebar then
 *      renders page 1 but `prevChatListLength` is never set → the sentinel never
 *      mounts at all → scrolling loads nothing for the whole session.
 *   3. Abort-on-state-change: any `chats` store update during the page fetch
 *      (new chat, title update, pinned refresh) silently discards the response.
 *      Usually self-heals via the 1s retry — unless (1) killed the retry.
 *   4. Short-page stop: a successful page with < 60 items is treated as "end of
 *      list"; the sentinel unmounts. If that page was truncated server-side,
 *      older chats become unreachable until the list re-initializes.
 *
 * FIX STRATEGY: a watchdog detects the stall and re-triggers Qwen's own machinery:
 *   - sentinel missing entirely (startup race, detectable as soon as a full page of
 *     chats renders — heals proactively, before you even scroll)  → simulated
 *     search+clear on the search box: Qwen's debounced handler sees an empty query
 *     and re-runs the chat-list init (fixes 2 and 4).
 *   - sentinel present but dead (user parked at the bottom, nothing loading)  →
 *     collapse/expand the "All chats" header; this unmounts/remounts the sentinel
 *     so it gets FRESH props (fixes 1, survives 3).
 * This userscript never talks to Qwen's API directly and never modifies page
 * data — it only clicks/types into Qwen's own UI, so it stays correct across
 * backend changes. Selectors have fallback chains in case of class renames.
 */

(function () {
  'use strict';
  if (window.__qwenScrollFix) return; // idempotent (SPA navigations, re-injection)

  var CFG = {
    TICK_MS: 1000,        // watchdog cadence
    STALL_MS: 4500,       // stall must persist this long before recovery
    SENTINEL_GAP_MS: 7000, // items >= one page but sentinel never mounted → heal proactively
    BOTTOM_GAP: 160,      // "near bottom" tolerance in px
    FULL_PAGE: 60,        // Qwen's page size; sentinel only makes sense at >= this
    MAX_ATTEMPTS: 2,      // recovery attempts per stall episode
    ATTEMPT_WINDOW: 7000, // time to judge whether an attempt produced a fetch/growth
    QUIET_BACKOFF_MS: 120000, // re-arm delay after failed attempts — NEVER loop the sidebar refresh
    TOGGLE_GAP_MS: 380,   // collapse → expand delay for the folder toggle
  };

  var state = {
    maxItems: 0,
    stallSince: 0,
    sentinelMissingSince: 0,
    attempts: 0,
    attemptFetchSeen: false,
    fetchNoGrowth: 0,
    endReached: false,
    recovering: false,
    lastRecoveryAt: 0,
    recoveries: 0,
    coolUntil: 0, // timestamp until which the watchdog stays fully idle (anti-loop latch)
  };

  var STYLE = 'background:#615ced;color:#fff;padding:1px 5px;border-radius:3px;font-weight:bold';
  function log() {
    if (console && console.log) {
      var args = Array.prototype.slice.call(arguments);
      args.unshift('[qwen-scroll-fix]');
      console.log.apply(console, ['%c' + args.shift(), STYLE].concat(args));
    }
  }

  /* ---------- request telemetry (works regardless of fetch/XHR adapter) ---------- */
  var lastFetchAt = 0;
  function noteFetch(url) {
    if (/\/api\/v[12]\/chats\/\?page=/.test(url)) {
      lastFetchAt = Date.now();
      var pm = url.match(/page=(\d+)/);
      if (pm && parseInt(pm[1], 10) > 1 && state.recovering) {
        state.attemptFetchSeen = true; // a real load-more page was fetched during the attempt
      }
      // a page-1 request means the list re-initialized: fresh pagination state.
      // Don't wipe the attempt counter if WE just triggered this re-init.
      if (pm && pm[1] === '1' && Date.now() - state.lastRecoveryAt > 10000) {
        if (state.attempts || state.endReached) log('list re-initialized by the app — resetting watchdog state');
        state.attempts = 0;
        state.endReached = false;
        state.stallSince = 0;
        state.sentinelMissingSince = 0;
        state.fetchNoGrowth = 0;
        state.coolUntil = 0;
      }
    }
  }
  try {
    var po = new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) { noteFetch(e.name); });
    });
    po.observe({ type: 'resource', buffered: true });
  } catch (e) { /* older engines: getEntriesByType fallback below still works */ }

  function recentFetch() {
    if (Date.now() - lastFetchAt < 3000) return true;
    var entries = performance.getEntriesByType('resource') || [];
    for (var i = entries.length - 1, seen = 0; i >= 0 && seen < 20; i--, seen++) {
      if (/\/api\/v[12]\/chats\/\?page=/.test(entries[i].name) &&
          Date.now() - entries[i].startTime < 4000) return true;
    }
    return false;
  }

  /* ---------- DOM probes with fallback chains ---------- */
  function q(sel) { try { return document.querySelector(sel); } catch (e) { return null; } }

  function getScroller() {
    var el = q('.sidebar-new-list-content') || q('.session-list-wrapper') || q('.session-list') ||
             q('.sidebar__list') || q('.sidebar-nav__list');
    if (!el) {
      var item = q('a[aria-label="chat-item"], .chat-item-drag-link');
      if (item) {
        var p = item.parentElement;
        while (p && p !== document.body) {
          var cs = getComputedStyle(p);
          if (p.scrollHeight > p.clientHeight + 4 && /auto|scroll/.test(cs.overflowY)) { el = p; break; }
          p = p.parentElement;
        }
      }
    }
    return el;
  }
  function countItems() {
    var n = document.querySelectorAll('a[aria-label="chat-item"]').length;
    if (!n) n = document.querySelectorAll('.chat-item-drag-link').length;
    return n;
  }
  // Sentinel: old desktop build uses .list-folder-loading-skeleton; the newer mobile
  // build renders skeleton rows (.qwen-chat-v2-skeleton) inside the list.
  function getSentinel() {
    return q('.list-folder-loading-skeleton') ||
           q('.sidebar__list .qwen-chat-v2-skeleton, .sidebar-nav__list .qwen-chat-v2-skeleton') ||
           q('.qwen-chat-v2-skeleton-row') && q('.qwen-chat-v2-skeleton-row').closest('.sidebar__list, .sidebar-nav__list, .session-list');
  }
  function getSearchInput() {
    return q('.chat-search-input') || (q('.chat-search') && q('.chat-search').querySelector('input'));
  }
  function getFolderButton() {
    return q('.list-folder .folder-button') ||
      (q('.session-list') && q('.session-list').querySelector('.folder-button'));
  }
  function sidebarVisible() {
    var w = q('.session-list-wrapper') || q('.sidebar__list') || q('.sidebar') || getScroller();
    if (!w) return false;
    var r = w.getBoundingClientRect();
    return r.width > 40 && r.height > 40;
  }
  function nearBottom(sc) {
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight <= CFG.BOTTOM_GAP;
  }
  function searchInputFocused() {
    var input = getSearchInput();
    return !!(input && document.activeElement === input);
  }
  function searchHasText() {
    var input = getSearchInput();
    return !!(input && input.value && String(input.value).trim());
  }

  /* ---------- recovery actions ---------- */
  // 1) Collapse/expand "All chats": remounts the sentinel with fresh React props.
  function folderToggle() {
    var fb = getFolderButton();
    if (!fb) return false;
    log('recovery: collapsing/expanding the "All chats" folder (remounts the load-more sentinel)');
    try { fb.click(); } catch (e) { return false; }
    setTimeout(function () {
      var fb2 = getFolderButton();
      if (fb2) { try { fb2.click(); } catch (e) {} }
    }, CFG.TOGGLE_GAP_MS);
    return true;
  }
  // 2) Simulated search + clear on the search box (no focusing): React suppresses
  //    input events whose value didn't change, so we must actually change the value.
  //    Typing one char runs the search path; clearing it makes Qwen's debounced
  //    handler see an empty query and re-run the full chat-list init — which resets
  //    prevChatListLength so the load-more sentinel mounts again.
  function searchReclear() {
    var input = getSearchInput();
    if (!input) return false;
    log('recovery: simulated search+clear on the search box (re-runs chat-list init)');
    try {
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '\u00a0');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      setTimeout(function () {
        try {
          setter.call(input, '');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          log('recovery: search cleared — chat-list init will re-run after debounce');
        } catch (e) { log('recovery: clear step failed:', e && e.message); }
      }, 900);
      return true;
    } catch (e) {
      log('recovery: searchReclear failed:', e && e.message);
      return false;
    }
  }

  function judgeAttempt() {
    if (state.maxItems > (state.judgeBaseline || 0)) {
      log('attempt succeeded — chat list grew to ' + state.maxItems);
      state.fetchNoGrowth = 0;
      state.attempts = 0;
      state.coolUntil = 0;
    } else if (state.attemptFetchSeen) {
      // server responded to a real load-more page but list didn't grow → short/duplicate page
      state.fetchNoGrowth++;
      log('attempt fetched a page but the list did not grow (' + state.fetchNoGrowth + 'x)');
    } else {
      // re-init fired (page=1 seen) but the sentinel STILL didn't mount / list unchanged.
      // This is the "recovery loops forever" failure — latch into a long cooldown so the
      // sidebar stops visually reloading, and only re-arm when the app state visibly changes.
      log('attempt produced no improvement — entering cooldown for ' + (CFG.QUIET_BACKOFF_MS / 1000) + 's to stop sidebar reload loops');
      state.coolUntil = Date.now() + CFG.QUIET_BACKOFF_MS;
      state.attempts = 0;
      state.endReached = false; // not a real end — the trigger just doesn't work here
    }
    // fetchNoGrowth >= 2 → treat as end of list until something changes
    if (state.fetchNoGrowth >= 2 && !state.endReached) {
      state.endReached = true;
      log('no new chats after repeated successful fetches — assuming end of list (watchdog paused until the list changes)');
    }
    state.attemptFetchSeen = false;
    state.judgeBaseline = 0;
  }

  // Scroll restore: searchReclear re-mounts the whole list, which resets the scroller
  // to the top. Save the position before recovery and force it back continuously
  // while the list re-renders — the app itself keeps resetting scrollTop, so a
  // single set is not enough; we hold the position with a short interval.
  var scrollHold = null; // { top, until, iv }
  function saveScrollPosition() {
    var sc = getScroller();
    if (!sc) return;
    if (scrollHold) { clearInterval(scrollHold.iv); }
    var top = sc.scrollTop;
    scrollHold = {
      top: top,
      until: Date.now() + 6000,
      iv: setInterval(function () {
        if (!scrollHold || Date.now() > scrollHold.until) {
          clearInterval(scrollHold.iv); scrollHold = null; return;
        }
        var sc2 = getScroller();
        if (!sc2) return;
        var want = Math.min(scrollHold.top, Math.max(0, sc2.scrollHeight - sc2.clientHeight));
        if (Math.abs(sc2.scrollTop - want) > 4) {
          sc2.scrollTop = want; // re-assert; the app may have reset it again
        }
      }, 120),
    };
  }
  function restoreScrollPosition() {
    if (!scrollHold) return;
    var sc = getScroller();
    if (!sc) return;
    var want = Math.min(scrollHold.top, Math.max(0, sc.scrollHeight - sc.clientHeight));
    if (Math.abs(sc.scrollTop - want) > 4) sc.scrollTop = want;
  }

  function recover() {
    if (state.recovering) return;
    if (searchInputFocused()) return; // never clobber a search the user is typing
    if (searchHasText()) return;      // never wipe an active search query
    saveScrollPosition();
    state.recovering = true;
    state.attempts++;
    state.recoveries++;
    state.lastRecoveryAt = Date.now();
    state.attemptFetchSeen = false;
    state.judgeBaseline = state.maxItems;
    var hadSentinel = !!getSentinel();
    var ok;
    if (hadSentinel && state.attempts === 1) {
      ok = folderToggle();
      if (!ok) ok = searchReclear();
    } else {
      // strongest, fixes both failure classes
      ok = searchReclear() || folderToggle();
    }
    log('recovery attempt #' + state.attempts +
        ' (sentinel ' + (hadSentinel ? 'present' : 'ABSENT') + '): ' +
        (ok ? 'dispatched' : 'no usable DOM handle — selectors may need updating'));
    // scroll hold runs continuously for a few seconds (see saveScrollPosition);
    // the judge fires after the attempt window as before
    setTimeout(restoreScrollPosition, 300);
    setTimeout(function () {
      state.recovering = false;
      restoreScrollPosition();
      judgeAttempt();
    }, CFG.ATTEMPT_WINDOW);
  }

  /* ---------- watchdog ---------- */
  function tick() {
    try {
      if (state.recovering) return;
      var now0 = Date.now();
      // anti-loop latch: after a failed recovery, stay idle until cooldown expires.
      // Re-arm early ONLY on a visible app-side change (list grew, re-init by the app itself).
      if (state.coolUntil && now0 < state.coolUntil) {
        if (countItems() > state.maxItems) {
          state.maxItems = countItems();
          state.coolUntil = 0;
          state.attempts = 0;
          log('list changed during cooldown — watchdog re-armed');
        }
        return;
      }
      if (state.coolUntil) state.coolUntil = 0;

      var sc = getScroller();
      if (!sc || !sidebarVisible()) return;

      var items = countItems();
      if (items === 0) { // first render, a search replacing the list, or empty account
        state.stallSince = 0;
        state.sentinelMissingSince = 0;
        return;
      }

      if (items > state.maxItems) {
        if (state.attempts || state.endReached) log('chat list is moving again: ' + state.maxItems + ' → ' + items);
        state.maxItems = items;
        state.stallSince = 0;
        state.sentinelMissingSince = 0;
        state.attempts = 0;
        state.endReached = false;
        state.fetchNoGrowth = 0;
        return;
      }
      state.maxItems = Math.max(state.maxItems, items);

      var sentinel = !!getSentinel();
      var now = Date.now();

      // Variant A (startup race): a full page of chats is rendered but the sentinel
      // never mounted → scroll loading is dead regardless of scroll position.
      // Detectable anywhere, so heal proactively without waiting for a scroll.
      if (!sentinel && state.maxItems >= CFG.FULL_PAGE && !recentFetch() &&
          !state.endReached && !searchInputFocused() && !searchHasText()) {
        if (!state.sentinelMissingSince) state.sentinelMissingSince = now;
        if (now - state.sentinelMissingSince >= CFG.SENTINEL_GAP_MS) {
          state.sentinelMissingSince = now;
          recover();
          return;
        }
      } else {
        state.sentinelMissingSince = 0;
      }

      // Variant B (dead retry loop): sentinel visible while the user is parked at
      // the bottom, nothing loading, count frozen.
      if (!nearBottom(sc)) { state.stallSince = 0; return; } // user isn't asking for more
      if (recentFetch()) { state.stallSince = 0; return; }   // a page request is in flight

      // Fewer chats than one full page and no sentinel → genuine end of a short list.
      if (!sentinel && state.maxItems < CFG.FULL_PAGE) { state.stallSince = 0; return; }

      if (!state.stallSince) state.stallSince = now;
      if (now - state.stallSince < CFG.STALL_MS) return;

      if (state.endReached) { state.stallSince = 0; return; }

      if (state.attempts >= CFG.MAX_ATTEMPTS) {
        // Attempts exhausted → latch into cooldown. Never loop the sidebar refresh.
        log('attempts exhausted (' + state.attempts + ') — cooldown for ' +
            (CFG.QUIET_BACKOFF_MS / 1000) + 's to stop sidebar reload loops');
        state.attempts = 0;
        state.stallSince = 0;
        state.sentinelMissingSince = 0;
        state.coolUntil = now + CFG.QUIET_BACKOFF_MS;
        return;
      }

      state.stallSince = now; // restart stall window → paces the next attempt
      recover();
    } catch (e) {
      // never let the watchdog break the page
      try { log('watchdog error (suppressed):', e && e.message); } catch (e2) {}
    }
  }

  setInterval(tick, CFG.TICK_MS);

  window.__qwenScrollFix = {
    state: state,
    recover: recover,
    cfg: CFG,
    version: '1.5.0',
  };
  log('watchdog active — status: window.__qwenScrollFix.state');
})();

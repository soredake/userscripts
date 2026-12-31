// ==UserScript==
// @name         Qwen Chat — restore "Archive" in the mobile chat menu
// @namespace    local.qwen-archive-mobile
// @version      1.0.0
// @description  chat.qwen.ai hides the "Archive" action from the sidebar chat three-dots menu on phone viewports (its mobile menu permission list simply omits "archive"). This script injects a working Archive item into the menu, reusing Qwen's own archive handler from React props — no API calls, fully localized, desktop untouched.
// @author       torokoshka
// @license      GPL-3.0
// @match        https://chat.qwen.ai/*
// @run-at       document-idle
// @noframes
// @grant        none
// @downloadURL  https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20%E2%80%94%20restore%20-Archive-%20in%20the%20mobile%20chat%20menu.user.js
// @updateURL    https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20%E2%80%94%20restore%20-Archive-%20in%20the%20mobile%20chat%20menu.user.js
// ==/UserScript==

/*
 * ROOT CAUSE (reverse-engineered from qwen-chat-fe 0.3.54):
 *
 *   The chat three-dots menu items are gated by a per-menu permission set:
 *     desktop: hI = ["pin","rename","clone","archive","share","select","download",
 *                     "move-to-project","move-from-project","delete","report"]
 *     mobile:  mI = ["pin","rename","clone","share","select","move-to-project",
 *                     "move-from-project","delete","report","suggestions"]   ← no "archive"!
 *   The mobile menu renders `permSet.has("archive") && <Archive/>` → the item is
 *   simply never rendered on phone viewports. Desktop is unaffected.
 *
 * FIX: the archive executor is threaded down as a React prop
 *   (archiveChatHandler(chatId) → POST /chats/{id}/archive via the app's own
 *   authenticated transport + sidebar refresh). When a menu popup opens, this
 *   script walks the popup's React fiber tree, grabs archiveChatHandler + chatId
 *   (+ onClose, and the app's i18n for the localized label), and inserts a native
 *   menu item before "Delete". Clicking it calls Qwen's own handler — same code
 *   path as the desktop item. Nothing is sent to the API directly.
 */

(function () {
  'use strict';
  if (window.__qwenArchiveMobileFix) return; // idempotent

  var CFG = {
    FIBER_MAX_HOPS: 60,
    MAX_INJECT_TRIES: 5,   // per popup instance, in case props render late
  };

  var STYLE = 'background:#615ced;color:#fff;padding:1px 5px;border-radius:3px;font-weight:bold';
  function log() {
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[qwen-archive-fix]');
    console.log.apply(console, ['%c' + args.shift(), STYLE].concat(args));
  }

  /* ---------- React fiber helpers ---------- */
  function findFiber(el) {
    for (var k in el) {
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) {
        return el[k];
      }
    }
    return null;
  }

  // Walk up from inside the popup: the trigger component ("xI") carries
  // { chatId, archiveChatHandler, onClose }; an ancestor carries i18n.
  function collectContext(fiber) {
    var ctx = null, i18n = null;
    for (var f = fiber, hops = 0; f && hops < CFG.FIBER_MAX_HOPS; f = f.return, hops++) {
      var p = f.memoizedProps || {};
      if (!ctx && typeof p.archiveChatHandler === 'function' && p.chatId) {
        ctx = {
          chatId: p.chatId,
          archive: p.archiveChatHandler,
          close: typeof p.onClose === 'function' ? p.onClose : null,
        };
      }
      if (!i18n && p.i18n && p.i18n && typeof p.i18n.t === 'function') i18n = p.i18n;
      if (ctx && i18n) break;
    }
    return { ctx: ctx, i18n: i18n };
  }

  /* ---------- menu popup handling ---------- */
  function hasArchiveAlready(list) {
    // Desktop menus already contain the archive icon → don't double-inject.
    var uses = list.querySelectorAll('use');
    for (var i = 0; i < uses.length; i++) {
      var href = uses[i].getAttribute('xlink:href') || uses[i].getAttribute('href') || '';
      if (href.indexOf('appicon-archive') !== -1) return true;
    }
    return false;
  }

  function buildItem(label) {
    var item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.className = 'qwen-chat-v2-dropdown-menu-item chat-menu-item';
    item.setAttribute('data-qwen-archive-item', '1');
    item.innerHTML =
      '<span class="qwen-chat-v2-dropdown-menu-item-content">' +
        '<span class="qwen-chat-v2-dropdown-menu-item-icon">' +
          '<span role="img" class="anticon"><svg width="1em" height="1em" fill="currentColor" aria-hidden="true" focusable="false"><use xlink:href="#appicon-archive"></use></svg></span>' +
        '</span>' +
        '<span class="qwen-chat-v2-dropdown-menu-item-label"></span>' +
      '</span>';
    item.querySelector('.qwen-chat-v2-dropdown-menu-item-label').textContent = label;
    return item;
  }

  function closeMenuFallback() {
    // Dropdowns close on outside interaction — simulate the cheapest one.
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }

  function tryInject(list, tries) {
    if (list.querySelector('[data-qwen-archive-item]')) return true;
    if (hasArchiveAlready(list)) return true; // desktop / already present

    var del = list.querySelector('.chat-menu-delete-item');
    if (!del) return false; // not a chat menu (e.g., user menu) — ignore quietly

    var fiber = findFiber(list) || findFiber(del);
    if (!fiber) { if (tries === 1) log('no React fiber on menu popup — skipping'); return false; }

    var found = collectContext(fiber);
    if (!found.ctx) {
      if (tries >= CFG.MAX_INJECT_TRIES) log('archiveChatHandler/chatId not found in fiber chain — app internals changed?');
      return false; // props may still be settling; retry on next mutation
    }
    var ctx = found.ctx;
    var label = found.i18n ? found.i18n.t('Archive') : 'Archive';

    var item = buildItem(label);
    item.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      try {
        log('archive →', ctx.chatId);
        ctx.archive(ctx.chatId); // Qwen's own handler: API + sidebar refresh
        if (ctx.close) ctx.close();
        setTimeout(closeMenuFallback, 60);
      } catch (e) {
        log('archive action failed:', e && e.message);
      }
    }, true);
    del.parentElement.insertBefore(item, del);
    log('Archive item injected (' + label + ') for chat', ctx.chatId);
    return true;
  }

  var seen = new WeakMap(); // popup list element → attempt count
  function handlePopup(list) {
    var n = seen.get(list) || 0;
    if (n >= CFG.MAX_INJECT_TRIES) return;
    seen.set(list, n + 1);
    tryInject(list, n + 1);
  }

  var observer = new MutationObserver(function () {
    var lists = document.querySelectorAll('.qwen-chat-v2-dropdown-menu-popup-list');
    for (var i = 0; i < lists.length; i++) {
      if (lists[i].querySelector('[data-qwen-archive-item]')) continue;
      handlePopup(lists[i]);
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  window.__qwenArchiveMobileFix = { version: '1.0.0', injectNow: function () {
    var lists = document.querySelectorAll('.qwen-chat-v2-dropdown-menu-popup-list');
    for (var i = 0; i < lists.length; i++) handlePopup(lists[i]);
  } };
  log('active — Archive will be injected into chat menus on mobile viewports');
})();

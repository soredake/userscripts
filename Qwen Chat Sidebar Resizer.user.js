// ==UserScript==
// @name         Qwen Chat Sidebar Resizer
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Change sidebar width to 300px on chat.qwen.ai
// @author       torokoshka
// @license      GPL-3.0
// @match        https://chat.qwen.ai/*
// @grant        none
// @downloadURL  https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20Sidebar%20Resizer.user.js
// @updateURL    https://github.com/soredake/userscripts/raw/main/Qwen%20Chat%20Sidebar%20Resizer.user.js
// ==/UserScript==

(function() {
    'use strict';

    function resizeSidebar() {
        const sidebar = document.querySelector('div#sidebar.sidebar');
        if (sidebar) {
            sidebar.style.width = '300px';
            sidebar.style.maxWidth = '300px';
            sidebar.style.minWidth = '300px';
            console.log('Sidebar resized to 300px');
        }
    }

    // Run immediately
    resizeSidebar();

    // Observe DOM changes in case sidebar loads dynamically
    const observer = new MutationObserver((mutations) => {
        resizeSidebar();
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    // Also try on window load
    window.addEventListener('load', resizeSidebar);
})();

(function () {
  'use strict';
  var STORAGE_KEY = 'cubrid-monitor-theme';
  var root = document.documentElement;

  function readTheme() {
    try {
      return localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : 'light';
    } catch (_) {
      return 'light';
    }
  }

  function saveTheme(theme) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch (_) {}
  }

  function applyTheme(theme) {
    var dark = theme === 'dark';
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', dark ? 'dark' : 'light');
    var btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.setAttribute('aria-pressed', String(dark));
      btn.setAttribute('aria-label', dark ? '라이트 테마로 전환' : '다크 테마로 전환');
      btn.title = dark ? '라이트 테마로 전환' : '다크 테마로 전환';
      var label = btn.querySelector('.theme-label');
      if (label) label.textContent = dark ? '밝은 화면' : '어두운 화면';
    }
  }

  applyTheme(readTheme());

  document.addEventListener('DOMContentLoaded', function () {
    applyTheme(readTheme());
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      saveTheme(next);
      applyTheme(next);
    });
  });
})();

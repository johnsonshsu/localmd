// Applied before first paint (loaded synchronously in <head>) so the page never flashes the wrong theme.
(function () {
  var t = null;
  try { t = localStorage.getItem('localmd-theme'); } catch (e) { /* storage blocked */ }
  if (!t) t = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
})();

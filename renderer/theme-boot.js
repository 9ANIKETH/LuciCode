'use strict';

/* Apply the saved theme before the first paint so there is no flash. */
(function () {
  var theme = 'dark';
  try {
    var saved = localStorage.getItem('lucidcode.theme') || localStorage.getItem('lucas.theme');
    if (saved === 'light') theme = 'light';
  } catch {
    /* ignore blocked storage */
  }
  document.documentElement.dataset.theme = theme;
})();

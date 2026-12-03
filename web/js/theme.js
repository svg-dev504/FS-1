// Light / night mode. Follows the computer's setting until the person presses
// a theme button (any element with data-theme-toggle); the choice is kept in
// this browser. Each page's <head> applies a saved choice before drawing, so
// there is no flash of the other theme.
const KEY = 'theme';

export function currentTheme() {
  const t = document.documentElement.dataset.theme;
  if (t === 'light' || t === 'dark') return t;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function label(b) {
  const dark = currentTheme() === 'dark';
  b.textContent = dark ? '☀' : '☾';
  b.title = dark ? 'Switch to light mode' : 'Switch to night mode';
  b.setAttribute('aria-label', b.title);
}

export function wireThemeButtons(root = document) {
  root.querySelectorAll('[data-theme-toggle]').forEach((b) => {
    if (b.dataset.wired) return;
    b.dataset.wired = '1';
    label(b);
    b.addEventListener('click', () => {
      const next = currentTheme() === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem(KEY, next); } catch (_) { /* private window: this page only */ }
      document.querySelectorAll('[data-theme-toggle]').forEach(label);
      window.dispatchEvent(new CustomEvent('themechange', { detail: next }));
    });
  });
}

matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => document.querySelectorAll('[data-theme-toggle]').forEach(label));
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => wireThemeButtons());
else wireThemeButtons();

// Synchronous pre-paint boot hint for theme and workspace shell geometry (zero FOUC / zero boot CLS).
(() => {
  try {
    const root = document.documentElement;
    const savedTheme = localStorage.getItem('gallery-theme');
    const prefersDark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = savedTheme === 'dark' || savedTheme === 'light' ? savedTheme : (prefersDark ? 'dark' : 'light');
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#141816' : '#F7F6F2');
    if (!root.dataset.accent) {
      root.dataset.accent = 'forest';
    }

    const path = location.pathname.replace(/\/$/, '') || '/';
    const nonWorkspace = /^\/(?:login|signup|consent|account\/|image\/)/.test(path);
    if (!nonWorkspace && localStorage.getItem('pg-shell-hint') === 'workspace') {
      root.dataset.pgBootShell = 'workspace';
      if (localStorage.getItem('pg-sidebar-collapsed') === '1') {
        root.dataset.pgBootCollapsed = '1';
      }
    }
  } catch {}
})();

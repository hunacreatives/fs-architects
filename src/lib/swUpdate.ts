// Service worker registration + update handoff.
//
// The SW precaches the whole app, so after a deploy every open hub keeps
// running the old build until the new SW takes over. A new SW never takes over
// on its own while any tab is open (a plain refresh or logging out doesn't do
// it either), so people kept seeing old screens. Instead we switch versions at
// a moment that can't lose work:
//   - when the page opens and a new version is already waiting,
//   - on the next in-app page change: the click becomes a full page load of
//     the new URL (they're leaving the page anyway),
//   - when the tab is hidden.
// Page changes are caught at history.pushState, before React renders the next
// route: once another tab has switched versions, this tab's old route chunks
// are gone from the cache, so waiting for React to render would hang on them.

let registration: ServiceWorkerRegistration | null = null;
let staleBuild = false; // another tab already switched; this tab runs the old build
let applying = false;
let targetUrl: string | null = null;

const go = () => {
  if (targetUrl) window.location.assign(targetUrl);
  else window.location.reload();
};

const updatePending = () => staleBuild || !!registration?.waiting;

/** Switch to the new version if one is ready. Returns true if switching. */
export function applyUpdateIfWaiting(url?: string): boolean {
  if (applying) return true;
  if (!updatePending()) return false;
  applying = true;
  targetUrl = url ?? null;
  if (staleBuild) { go(); return true; }
  registration!.waiting!.postMessage({ type: 'SKIP_WAITING' }); // controllerchange → go()
  setTimeout(go, 3000); // never leave a click hanging if the handoff stalls
  return true;
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;

  // First visit: the SW claiming the page isn't a version change.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (applying) go();
    else if (hadController) staleBuild = true;
  });

  // In-app navigation (React Router) → full load of the target on the new version.
  const pushState = history.pushState.bind(history);
  history.pushState = (data: unknown, unused: string, url?: string | URL | null) => {
    if (url != null && updatePending()) {
      const target = new URL(String(url), window.location.href);
      if (target.origin === window.location.origin && target.pathname !== window.location.pathname
        && applyUpdateIfWaiting(target.href)) return;
    }
    pushState(data, unused, url);
  };
  // Back/forward: the URL has already changed, so a reload lands on it.
  window.addEventListener('popstate', () => { applyUpdateIfWaiting(); });

  const start = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      registration = reg;
      // Already waiting when this page opened: nothing on screen yet worth keeping.
      if (hadController) applyUpdateIfWaiting();
      // The hub stays open all day (installed app), so look for new deploys
      // every 30 min and whenever the tab comes back.
      const check = () => { reg.update().catch(() => {}); };
      setInterval(check, 30 * 60 * 1000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check();
        else applyUpdateIfWaiting();
      });
    }).catch(() => {});
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

// Safety net: a page file from an older build failed to load (deleted after a
// deploy). Reload once onto the current build instead of showing a blank screen.
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem('fs-chunk-reload') || 0);
    if (Date.now() - last < 10000) return; // already tried; don't loop
    sessionStorage.setItem('fs-chunk-reload', String(Date.now()));
  } catch { /* storage blocked — reload anyway */ }
  event.preventDefault();
  window.location.reload();
});

// 2.15 (FR-357, V101): a new version of the app is ready (vite-plugin-pwa's onNeedReload: the new
// service worker took over). The page reloads only when that takes nothing from the user: once it
// is hidden, or as soon as the app is quiet (S1, nothing open, no ride — AppStore.quietForReload).
// Before the reload the store notes what is on screen, and the next boot shows it again once.

const QUIET_CHECK_MS = 15_000;

export interface ReloadDeps {
  /** Nothing would be lost by a reload now. */
  quiet: () => boolean;
  /** Just before the reload (the store saves the screen and the panel). */
  before: () => void;
  reload: () => void;
  doc?: Document;
  everyMs?: number;
}

/** Reloads once, when the page is hidden or quiet; returns a function that gives up waiting. */
export function reloadWhenQuiet(d: ReloadDeps): () => void {
  const doc = d.doc ?? document;
  let done = false;
  const stop = () => {
    done = true;
    doc.removeEventListener("visibilitychange", onVisibility);
    clearInterval(timer);
  };
  const go = () => {
    if (done) return;
    stop();
    d.before();
    d.reload();
  };
  const check = () => {
    if (doc.visibilityState === "hidden" || d.quiet()) go();
  };
  function onVisibility() {
    check();
  }
  doc.addEventListener("visibilitychange", onVisibility);
  const timer = setInterval(check, d.everyMs ?? QUIET_CHECK_MS);
  check();
  return stop;
}

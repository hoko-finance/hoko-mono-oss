/**
 * In the iOS / Android shells, link clicks that leave the app go to the
 * in-app browser (#2339).
 *
 * The page is served from the shell's own origin, so every http(s) link is
 * external. Left alone, WKWebView ignores `target="_blank"` and Capacitor
 * hands such a click (and any top-level navigation away from the app) to
 * Safari — the user is thrown out of the app for a help page, and a link
 * without `target` would have navigated the app's only WebView away if
 * Capacitor didn't catch it. Routing them through `openExternal` keeps the
 * user in the app (SFSafariViewController) and keeps one exit for every
 * external URL.
 *
 * Listens in the bubble phase on the document, after React's root listener:
 * a component that handles the click itself (`preventDefault`) wins. Other
 * schemes (`mailto:`, `tel:`) are left to the system.
 */
export function installExternalLinkHandler(
  doc: Document,
  open: (url: string) => void,
): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const url = externalLinkTarget(e.target, doc.location.href);
    if (!url) return;
    e.preventDefault();
    open(url);
  };
  doc.addEventListener('click', onClick);
  return () => doc.removeEventListener('click', onClick);
}

/** The absolute http(s) URL a click on `target` would leave the page for */
export function externalLinkTarget(
  target: EventTarget | null,
  pageHref: string,
): string | null {
  const el =
    target && 'closest' in target && typeof target.closest === 'function'
      ? (target as Element).closest('a[href]')
      : null;
  if (!el || el.hasAttribute('download')) return null;
  let url: URL;
  try {
    url = new URL(el.getAttribute('href') ?? '', pageHref);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.origin === new URL(pageHref).origin) return null;
  return url.href;
}

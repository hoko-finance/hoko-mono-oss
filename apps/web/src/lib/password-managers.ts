import { SECRET_INPUT_ATTRS } from './secret-input';

/**
 * Keeps password managers out of the signed-in app: nothing in it is a login,
 * yet they put their icon into fields and drop a panel over the page on
 * focus (a search box, a watchlist group's name, an order's price).
 *
 * In one place rather than on each field: there are some sixty, more with
 * every dialog, and the chart library makes its own.
 * - 1Password skips a whole page whose `<body>` has its marker (read from
 *   its extension 8.12, `inline/injected.js`).
 * - Bitwarden, LastPass and Dashlane judge field by field, so every field
 *   gets theirs as it is added.
 * - Apple's (Safari, the iCloud Passwords extension) has no marker. It goes
 *   by the words in and around a field: 「代码」 (code) or "Account name" next
 *   to one brings its prompt up, and only other words, or `search` in the
 *   name of a search box (packages/ui CommandInput), keep it away. Secrets
 *   aren't `type="password"` for the same reason (secret-input.ts).
 *
 * Only while signed in (App.tsx `Layout`): on the login page a manager
 * filling in the email is welcome.
 */

const BODY_MARKER = 'data-1p-ignore';

const FIELD_MARKERS = Object.entries(SECRET_INPUT_ATTRS).filter(([name]) =>
  name.startsWith('data-'),
);

function markField(field: Element): void {
  for (const [name, value] of FIELD_MARKERS) {
    if (!field.hasAttribute(name)) field.setAttribute(name, String(value));
  }
}

function markFields(root: Element): void {
  if (root.matches('input, textarea')) markField(root);
  // Live collections: this runs on every element added to the page, and
  // they cost next to nothing where there is no field
  for (const tag of ['input', 'textarea']) {
    for (const field of root.getElementsByTagName(tag)) markField(field);
  }
}

/** Returns the undo, for signing out */
export function ignorePasswordManagers(): () => void {
  const { body } = document;
  body.setAttribute(BODY_MARKER, 'true');
  markFields(body);
  const observer = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node instanceof Element) markFields(node);
      }
    }
  });
  observer.observe(body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    body.removeAttribute(BODY_MARKER);
  };
}

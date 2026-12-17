import { expect, test } from 'bun:test';
import {
  EDITION_DESKTOP_NAV,
  EDITION_PUBLIC_ROUTES,
  EDITION_ROUTES,
  EDITION_SETTINGS_ENTRIES,
} from './edition';

/**
 * Checks on the edition seam (#900) that don't depend on "which
 * implementation": this file ships with the open-source export (where
 * edition.tsx has been overwritten by .oss.tsx), so it only imports whichever
 * one is active. The cross-check of both implementations is in
 * edition.seam.test.ts (stripped on export).
 */
const paths = new Set(EDITION_ROUTES.map((r) => r.path));

test('routes open before login stay mounted after login (otherwise the same link 404s after login)', () => {
  for (const r of EDITION_PUBLIC_ROUTES) expect(paths).toContain(r.path);
});

test('navigation and settings entries all point to routes mounted in the seam', () => {
  for (const n of EDITION_DESKTOP_NAV) expect(paths).toContain(n.to);
  for (const e of EDITION_SETTINGS_ENTRIES) expect(paths).toContain(e.to);
});

test('route paths are unique (only the first duplicated path in Routes takes effect)', () => {
  expect(paths.size).toBe(EDITION_ROUTES.length);
});

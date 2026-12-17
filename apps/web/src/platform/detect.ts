import type { HokoDesktopBridge, Platform } from './types';

/**
 * Which shell this page runs in, from its two possible sources.
 *
 * - `buildPlatform` (`VITE_PLATFORM`): only iOS / Android are honored. Their
 *   shells bundle the frontend, so each gets its own build with the variable
 *   set. Any other value (unset, `web`, a typo, or `electron`) is ignored:
 *   Electron runs the hosted web build, so a build-time `electron` would
 *   describe a bundle that is never shipped.
 * - `desktopMarker` (`window.hokoDesktop`): set by the Electron preload. A
 *   missing or malformed marker falls back to web — a stray global must not
 *   turn a browser tab into "desktop" and hide its push entry.
 *
 * The build flag wins: a mobile bundle never runs under the desktop preload,
 * so a marker there can only be noise.
 */
export function detectPlatform(input: {
  buildPlatform: unknown;
  desktopMarker: unknown;
}): Platform {
  const { buildPlatform, desktopMarker } = input;
  if (buildPlatform === 'ios' || buildPlatform === 'android') {
    return buildPlatform;
  }
  if (isDesktopBridge(desktopMarker)) return 'electron';
  return 'web';
}

export function isDesktopBridge(value: unknown): value is HokoDesktopBridge {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { platform?: unknown }).platform === 'electron'
  );
}

import type { Lang } from '../lang';

/**
 * Shape of dictionary entries: `slug → { zh, en }`, one entry writing all
 * languages side by side in one place.
 *
 * Side by side rather than one file per language: adding copy touches one
 * entry, and missing a language makes `Record<Lang, string>` here fail the
 * build on the spot; when a third language is added, one more item in
 * `LANGS` makes typecheck name every entry's missing cell. To hand off to a
 * translation platform, export a flat "slug → translation" table per
 * language; the source remains here.
 */
export type Messages = Readonly<Record<string, Readonly<Record<Lang, string>>>>;

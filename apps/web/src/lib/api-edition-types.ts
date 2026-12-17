/**
 * Export shape of the request-layer seam `lib/api-edition.ts` (hosted) /
 * `api-edition.oss.ts` (open source) (#900, epic #891). Lives on the
 * open-source path; both implementations are typed against it, and
 * api-edition.seam.test.ts assigns both modules to it wholesale and compares
 * export names.
 *
 * Why not merged into `src/edition.tsx`: lib/api.ts calls it on every
 * request, and edition's hosted version imports hosted pages → hosted client
 * → lib/api.ts; combined, that's an import cycle.
 *
 * Relative paths only, no `@/` alias imports: lib/api.ts is imported directly
 * by the repo-root tests/, so every file on this chain must resolve under the
 * root `bun test` / tests typecheck (same as the note in lib/api.ts).
 */
export interface ApiEdition {
  /**
   * Headers added to every API request; returning init unchanged = add
   * nothing
   */
  withEditionHeaders: (
    init: RequestInit | undefined,
  ) => RequestInit | undefined;
}

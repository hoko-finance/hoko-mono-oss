/**
 * Export shape of the live / paper switch access seam (open-source path;
 * both implementations are typed by it, see the seam files' headers).
 *
 * Whether this user may switch the page between live and paper in place
 * (epic #2346), as a hook: `undefined` while the answer loads, `false` when
 * switching isn't possible here at all. `lib/paper-switch/access.ts`
 * (hosted: the live terminal asks the server's allowlist) /
 * `access.oss.ts` (public edition: only when the self-hosted gateway
 * declared both backends started, #2375)
 */
export type UsePaperSwitchAccess = () => boolean | undefined;

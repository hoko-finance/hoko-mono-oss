/**
 * **Seam file**: whether this build is the paper-only edition
 * (`oss:export --edition paper`, whose `paper-only.paper.ts` says `true`).
 *
 * That edition ships without live exchange trading code, so it must never
 * run as a live deployment: api / engine read `HOKO_PAPER` as on whatever
 * the environment says, and the web shows the paper surface on any host.
 * Here (the private repo, every other edition) it is `false` and nothing
 * changes — the paper deployment is still chosen by `HOKO_PAPER=1` and the
 * `paper.` hostname.
 */
export const PAPER_ONLY_BUILD: boolean = false;

import { DECLARED_SERVICES, selfHostedSwitchOpen } from '../paper-mode';
import type { UsePaperSwitchAccess } from './types';

/**
 * Live / paper switch access seam · public edition (`oss:export` overwrites
 * access.ts with this). Allowed only when the self-hosted gateway declared
 * that it started both backends (`services: 'both'`, #2375) — then for
 * everyone, with no request: the operator limits paper access on the paper
 * api (`PAPER_ALLOWED_EMAILS`), not here. Every other self-hosted copy runs
 * one backend and has nothing to switch to. Fixed per page load
 */
export const usePaperSwitchAccess: UsePaperSwitchAccess = () =>
  selfHostedSwitchOpen(DECLARED_SERVICES);

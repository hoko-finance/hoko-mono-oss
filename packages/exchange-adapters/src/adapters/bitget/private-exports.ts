/**
 * **Seam file**: Bitget order classifiers re-exported for the ops scripts.
 * `private-exports.paper.ts` (empty) replaces it in the paper-only edition,
 * which has neither the scripts nor the live client they come from.
 */
export {
  bitgetIsReduceOnly,
  bitgetOrderKind,
  bitgetTriggerLeg,
} from './rest-private';

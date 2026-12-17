/**
 * Number → decimal string: the implementation is consolidated into
 * decimal-format in `@hoko/schemas` (#399).
 *
 * This only re-exports, keeping the old import path (a dozen-plus
 * `from './decimal'` in api). The definition, guards (audit L1/L2) and past
 * incident notes all live in that copy; don't write another one here — api,
 * engine and schemas used to be copies of each other, and all three printed
 * `84471.13` as `84471.130000000005`.
 */
export {
  amountString,
  decimalString,
  formatDecimal,
  gridDecimalString,
  PRICE_DP,
  QTY_DP,
  snapDecimals,
  stepDecimals,
  subtractDecimalStrings,
} from '@hoko/schemas';

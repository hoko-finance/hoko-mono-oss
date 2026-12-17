import { account } from './account';
import { apiKey } from './api-key';
import { auth } from './auth';
import { confirm } from './confirm';
import { editionMessages } from './edition';
import { exchange } from './exchange';
import { marketData } from './market-data';
import { markets } from './markets';
import { misc } from './misc';
import { notify } from './notify';
import { oauth } from './oauth';
import { option } from './option';
import { order } from './order';
import { paper } from './paper';
import { perp } from './perp';
import { positions } from './positions';
import { priceAlert } from './price-alert';
import { shell } from './shell';
import { signupOffer } from './signup-offer';
import { tpsl } from './tpsl';
import { tradeNote } from './trade-note';
import { tradePlaybook } from './trade-playbook';

/**
 * The site-wide dictionary: `slug → { zh, en }` (key conventions in
 * i18n/index.ts).
 *
 * Split into several files by UI area only so no single file grows to
 * thousands of lines. Slugs start with their file name, so domains never
 * collide when merged; a collision would make `...spread` **silently
 * overwrite** the earlier one with the later, guarded by
 * tests/web-i18n-messages.test.ts.
 *
 * A call site using a slug missing from the dictionary fails to compile
 * (`t()`'s key type is `keyof typeof messages`); an entry missing a language
 * fails to compile too (the `Messages` type).
 *
 * The edition seam's entries are merged in last (`./edition`, #900): entries
 * used only by hosted code / TradingView live in their own directories, the
 * open-source seam is empty, and those keys don't exist in the open-source
 * dictionary at all.
 */
export const messages = {
  ...shell,
  ...auth,
  ...exchange,
  ...order,
  ...perp,
  ...option,
  ...tpsl,
  ...positions,
  ...notify,
  ...misc,
  ...confirm,
  ...signupOffer,
  ...paper,
  ...tradeNote,
  ...tradePlaybook,
  ...priceAlert,
  ...marketData,
  ...markets,
  ...apiKey,
  ...oauth,
  ...account,
  ...editionMessages,
} as const;

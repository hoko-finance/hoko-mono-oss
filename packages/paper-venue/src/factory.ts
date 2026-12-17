/**
 * Turning a process into a paper venue (#1898): `installPaperAdapters`
 * re-registers the OKX and Bitget adapter factories so that every
 * `getAdapter(x).createPrivateClient(...)` in api / engine returns a
 * PaperTradingClient — the existing trading code runs unchanged on Hoko's
 * own matching (Discussion #1895). The apps call it once at boot when
 * `HOKO_PAPER=1` (wiring: #1899 / #1900, not here).
 *
 * ## What the paper factory changes, per client
 * - **Public**: the live client of that venue, passed through untouched
 *   except `getInstruments('perp')`, mapped through `toPaperInstrument`
 *   (coins, contractMultiplier 1, Hoko leverage cap; inverse / non-USDT /
 *   non-live perps dropped). Other market types pass through: market pages
 *   still browse them, and the private client refuses to trade them.
 * - **Private**: `PaperTradingClient` for the wallet named in the
 *   credentials (`paperCredentials`), following the factory's venue.
 * - **capabilities**: `paperCapabilities` (see there, one set for both).
 *
 * ## Paper never mixes with live
 * After install, constructing a private client from anything that is not
 * paper credentials **throws**, for every registered exchange (Deribit
 * too): the paper deployment has its own database, so a real key reaching
 * it is a configuration error, and failing loudly beats placing a real
 * order from a process whose positions are fake.
 */

import type { Db } from '@hoko/db';
import {
  type AdapterConfig,
  DAYS_MS,
  type ExchangeAdapterFactory,
  type ExchangeCapabilities,
  type ExchangeCredentials,
  getAdapter,
  listAdapters,
  type PrivateTradingClient,
  type PublicMarketClient,
  registerAdapter,
} from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import {
  type PaperBus,
  type PaperKv,
  type RedisLike,
  redisPaperBus,
  redisPaperKv,
} from './bus';
import { PaperTradingClient } from './client';
import {
  createPaperMarket,
  type PaperMarket,
  paperPerpInstruments,
} from './market';
import { isPaperSource, type PaperSource } from './store';

// —— credentials ————————————————————————————————————————————————————

/**
 * Paper credentials carry only the wallet owner: `apiKey = 'paper:<userId>'`.
 * They use the existing OKX/Bitget credential variant (apiKey / apiSecret /
 * passphrase) so the binding, encryption and decryption code paths stay
 * untouched; secret and passphrase are this fixed placeholder.
 *
 * The placeholder is a deliberately unique string: decryption registers
 * credential values for log redaction (`registerSecretsIn`), and a common
 * word there would turn every log line containing it into `***`.
 */
export const PAPER_API_KEY_PREFIX = 'paper:';
export const PAPER_PLACEHOLDER_SECRET = 'hoko-paper-venue-has-no-secret';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function paperCredentials(
  exchange: PaperSource,
  userId: string,
): ExchangeCredentials {
  const apiKey = `${PAPER_API_KEY_PREFIX}${userId}`;
  // Deribit's credential variant has no passphrase (epic #1997): same
  // shape a real Deribit binding seals, so the bind / decrypt paths stay
  // the same code
  if (exchange === 'deribit') {
    return { exchange, apiKey, apiSecret: PAPER_PLACEHOLDER_SECRET };
  }
  return {
    exchange,
    apiKey,
    apiSecret: PAPER_PLACEHOLDER_SECRET,
    passphrase: PAPER_PLACEHOLDER_SECRET,
  };
}

/** The wallet owner of paper credentials; null for anything else. */
export function paperUserIdOf(credentials: ExchangeCredentials): string | null {
  if (
    credentials.exchange !== 'okx' &&
    credentials.exchange !== 'bitget' &&
    credentials.exchange !== 'deribit'
  ) {
    return null;
  }
  if (
    !credentials.apiKey.startsWith(PAPER_API_KEY_PREFIX) ||
    credentials.apiSecret !== PAPER_PLACEHOLDER_SECRET ||
    ('passphrase' in credentials
      ? credentials.passphrase !== PAPER_PLACEHOLDER_SECRET
      : credentials.exchange !== 'deribit')
  ) {
    return null;
  }
  const userId = credentials.apiKey.slice(PAPER_API_KEY_PREFIX.length);
  return UUID.test(userId) ? userId : null;
}

export class PaperGuardError extends Error {
  constructor(exchange: ExchangeId) {
    // Never echo the credentials: they may be a real key
    super(
      `paper deployment: refusing to construct a live ${exchange} private client (credentials are not paper credentials)`,
    );
    this.name = 'PaperGuardError';
  }
}

// —— capabilities ——————————————————————————————————————————————————

/**
 * What the paper venue declares, for **both** sources — the api's code
 * paths are chosen by these flags, and the PR's table maps each against
 * OKX / Bitget. In short:
 *
 * - `orders.*`: the OKX/Bitget set (amend, attached TP/SL on perps and
 *   amending it), so drag-to-amend, attached protection and the resting
 *   order's TP/SL editor run their native paths.
 * - `conditional.attachedTpSl` / `amendAttachedTpSl`: **false** (Bitget's
 *   values). A plan order's protection then goes on platform legs (the
 *   engine), which already covers trailing / breakeven / split TP;
 *   modelling native legs on an untriggered plan order would be a second
 *   protection path for no user-visible gain.
 * - `conditional.triggerPriceSources`: last / mark only (triggers.ts: the
 *   paper engine follows no index stream; an index trigger would never be
 *   evaluated).
 * - `trailingStop: false` (both venues): trailing runs on platform legs.
 * - `perp.hedgeMode: false`: one-way positions only.
 * - `history`: the paper tables keep everything; the windows only bound
 *   the sync's look-back, one "deep" tier is not needed.
 * - `accountStream`: all true, served over the paper Redis (bus.ts).
 * - Options (epic #1997): `marketTypes` lists `option` — buyer-only,
 *   coin-margined, on the sources `paperCoinBalancesOn` names (the client
 *   refuses option refs elsewhere; the api only routes options to
 *   `OPTION_TRADE_EXCHANGES` anyway). `attachedTpSl.option: false`: option
 *   protection is platform legs, as on every live venue.
 *   `optionReduceOnly: true`: the api then sends closes reduce-only, and
 *   the paper venue clips them to the free position instead of refusing a
 *   close that a just-filled sell made a hair too big.
 */
export const paperCapabilities: ExchangeCapabilities = {
  marketTypes: ['perp', 'option'],
  orders: {
    timeInForce: ['gtc', 'ioc', 'fok', 'postOnly'],
    amend: true,
    attachedTpSl: { perp: true, option: false },
    amendAttachedTpSl: true,
    optionReduceOnly: true,
  },
  conditional: {
    stopMarket: true,
    stopLimit: true,
    trailingStop: false,
    triggerPriceSources: ['last', 'mark'],
    attachedTpSl: false,
    amendAttachedTpSl: false,
    amend: true,
  },
  perp: { marginModes: ['cross', 'isolated'], hedgeMode: false },
  broker: { mechanism: 'none' },
  accountStream: { orders: true, fills: true, positions: true, balances: true },
  history: {
    fillsWindowMs: 90 * DAYS_MS,
    orderHistory: true,
    orderHistoryWindowMs: 90 * DAYS_MS,
  },
};

/**
 * Deribit as a paper source (epic #1997, #2002): **options only**. The live
 * Deribit adapter trades only options too (its perps are coin-margined,
 * which `toPaperInstrument` refuses anyway), so `perp` is not declared and
 * the paper client refuses Deribit perps. Everything else as for the other
 * sources: one venue, one set of rules.
 */
export const paperDeribitCapabilities: ExchangeCapabilities = {
  ...paperCapabilities,
  marketTypes: ['option'],
  orders: {
    ...paperCapabilities.orders,
    attachedTpSl: { perp: false, option: false },
  },
  perp: undefined,
};

/** The paper capabilities a source declares. */
export function paperCapabilitiesOf(source: PaperSource): ExchangeCapabilities {
  return source === 'deribit' ? paperDeribitCapabilities : paperCapabilities;
}

// —— factory ———————————————————————————————————————————————————————

/** The live public client with `getInstruments('perp')` under paper rules. */
export function paperPublicClient(
  base: PublicMarketClient,
): PublicMarketClient {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'getInstruments') {
        return (type: Parameters<PublicMarketClient['getInstruments']>[0]) =>
          type === 'perp'
            ? paperPerpInstruments(target)
            : target.getInstruments(type);
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface PaperVenueDeps {
  db: Db;
  bus: PaperBus;
  kv: PaperKv;
  market: PaperMarket;
  now?: () => number;
}

export function paperAdapterFactory(
  base: ExchangeAdapterFactory,
  deps: PaperVenueDeps,
): ExchangeAdapterFactory {
  if (!isPaperSource(base.id)) {
    throw new Error(`paper venue: no paper market for ${base.id}`);
  }
  const source: PaperSource = base.id;
  return {
    id: base.id,
    capabilities: paperCapabilitiesOf(source),
    createPublicClient(config?: AdapterConfig): PublicMarketClient {
      return paperPublicClient(base.createPublicClient(config));
    },
    createPrivateClient(
      credentials: ExchangeCredentials,
      _config?: AdapterConfig,
    ): PrivateTradingClient {
      const userId =
        credentials.exchange === source ? paperUserIdOf(credentials) : null;
      if (!userId) throw new PaperGuardError(base.id);
      return new PaperTradingClient(userId, source, deps);
    },
  };
}

/** Every other exchange: public data as before, no private client at all. */
function guardedFactory(base: ExchangeAdapterFactory): ExchangeAdapterFactory {
  return {
    id: base.id,
    capabilities: base.capabilities,
    createPublicClient: (config) => base.createPublicClient(config),
    createPrivateClient() {
      throw new PaperGuardError(base.id);
    },
  };
}

export interface InstalledPaperVenue {
  market: PaperMarket;
  bus: PaperBus;
  kv: PaperKv;
  /** Restores the factories that were registered before (tests, tooling) */
  uninstall(): void;
}

/**
 * Re-registers every adapter for the paper deployment. Pass either an
 * ioredis-shaped `redis` (production) or a ready `bus` + `kv` (tests).
 * `config` is used for the venue's own market reads (books, marks,
 * instruments): live public endpoints, never the venues' demo ones.
 */
export function installPaperAdapters(
  params: {
    db: Db;
    config?: AdapterConfig;
    now?: () => number;
    /**
     * Override the live public clients (tests stub the book here). A
     * source left out gets its live client — created, never called unless
     * the test trades that source
     */
    publicClients?: Partial<Record<PaperSource, PublicMarketClient>>;
  } & ({ redis: RedisLike } | { bus: PaperBus; kv: PaperKv }),
): InstalledPaperVenue {
  const previous = listAdapters();
  const bus = 'redis' in params ? redisPaperBus(params.redis) : params.bus;
  const kv = 'redis' in params ? redisPaperKv(params.redis) : params.kv;
  const live = (source: PaperSource) =>
    params.publicClients?.[source] ??
    getAdapter(source).createPublicClient(params.config);
  const market = createPaperMarket(
    { okx: live('okx'), bitget: live('bitget'), deribit: live('deribit') },
    params.now ? { now: params.now } : {},
  );
  const deps: PaperVenueDeps = {
    db: params.db,
    bus,
    kv,
    market,
    ...(params.now ? { now: params.now } : {}),
  };
  for (const factory of previous) {
    registerAdapter(
      isPaperSource(factory.id)
        ? paperAdapterFactory(factory, deps)
        : guardedFactory(factory),
    );
  }
  return {
    market,
    bus,
    kv,
    uninstall() {
      for (const factory of previous) registerAdapter(factory);
    },
  };
}

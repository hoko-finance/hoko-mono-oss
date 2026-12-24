import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@hoko/ui';
import { lazy, Suspense, useId, useState, useSyncExternalStore } from 'react';
import {
  ChartPickLineToggleRow,
  ConfirmSettingsHeader,
  ConfirmSettingsList,
} from '@/components/confirm-settings';
import { DraftRiskSettings } from '@/components/draft-risk-settings';
import {
  MODAL_GUTTER,
  MODAL_GUTTER_SCROLL,
  MODAL_HEAD,
  MODAL_SCROLL,
  ModalSheet,
} from '@/components/modal-sheet';
import { PendingOrderTtlRow } from '@/components/pending-order-ttl-setting';
import { QuickTradeToggleRow } from '@/components/quick-trade-toggle';
import { SettingLabel } from '@/components/setting-label';
import { SettingsGroup } from '@/components/settings-group';
import { SlippageSettingRow } from '@/components/slippage-setting';
import {
  AlertSoundToggleRow,
  FillSoundToggleRow,
  SilentModeSoundRow,
  TpslSoundToggleRow,
} from '@/components/sound-toggles';
import { type MessageKey, t } from '@/i18n';
import { BRAND } from '@/lib/product-brand';
import type { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import type {
  ChartVisibility,
  VisibilityKind,
} from '@/lib/vela/chart-visibility';
import { favoritesBarShown } from '@/lib/vela/drawing-favorites';
import {
  type PerpChartLayers,
  resolveTpSplitPct,
  TP_SPLIT_PCTS,
  usePerpChartLayers,
  usePerpTpSplitPct,
  useUiStore,
} from '@/stores/ui';

export const TRADE_SETTINGS_TABS = [
  'chart',
  'orders',
  'shortcuts',
  'presets',
] as const;
export type TradeSettingsTab = (typeof TRADE_SETTINGS_TABS)[number];

/** A watch-only chart's tabs (`trading: false`): nothing to order or preset */
const WATCH_TABS: readonly TradeSettingsTab[] = ['chart', 'shortcuts'];
/** The display layers a watch-only chart (the Markets page) draws */
const WATCH_LAYERS: ReadonlySet<string> = new Set(['symbolWatermark']);

const TAB_LABEL = {
  chart: 'perp-trade-settings-tab-chart',
  orders: 'perp-trade-settings-tab-orders',
  shortcuts: 'perp-trade-settings-tab-shortcuts',
  presets: 'perp-trade-settings-tab-presets',
} as const satisfies Record<TradeSettingsTab, MessageKey>;

/**
 * Two rows ahead of the overlays: one-tap show/hide for user-added
 * indicators / drawings. State is read live from the chart and not stored
 * in layers:v1; see lib/vela/chart-visibility.ts for why
 */
const VISIBILITY_ROWS: readonly {
  kind: VisibilityKind;
  label: MessageKey;
  hint: MessageKey;
}[] = [
  {
    kind: 'indicators',
    label: 'perp-chart-indicators',
    hint: 'perp-chart-indicators-hint',
  },
  {
    kind: 'drawings',
    label: 'perp-chart-drawings',
    hint: 'perp-chart-drawings-hint',
  },
];

const NO_VISIBILITY = {
  subscribe: () => () => {},
  snapshot: () => null,
};

interface LayerRow {
  layer: keyof PerpChartLayers;
  label: MessageKey;
  hint: MessageKey;
  /**
   * Desktop only: on small screens all chart trading is read-only (#949),
   * and the entry line has no buttons to keep visible
   */
  desktopOnly?: boolean;
  /** Small screens only (#1050): governs the full-page small-screen chart */
  sheetOnly?: boolean;
  /** Paper host only: the line it governs doesn't exist on the live host */
  paperOnly?: boolean;
}

/**
 * The one layer that is about trading rather than drawing: the entry line's
 * buttons (close ×, reverse ⇅, drag out TP / SL) kept visible, so it sits
 * with the quick-trade toggle under 从图表交易 (Trading from the chart)
 */
const TRADING_LAYER_ROWS: readonly LayerRow[] = [
  {
    layer: 'entryButtons',
    label: 'perp-chart-entry-buttons',
    hint: 'perp-chart-entry-buttons-hint',
    desktopOnly: true,
  },
];

/**
 * Overlay toggles, ordered by "weight" on the chart: trading-related first,
 * purely visual annotations last
 */
const DISPLAY_LAYER_ROWS: readonly LayerRow[] = [
  {
    layer: 'orders',
    label: 'perp-chart-open-orders',
    hint: 'perp-chart-open-orders-hint',
  },
  {
    layer: 'positions',
    label: 'perp-chart-positions',
    hint: 'perp-chart-positions-hint',
  },
  {
    layer: 'sheetLines',
    label: 'perp-chart-sheet-lines',
    hint: 'perp-chart-sheet-lines-hint',
    sheetOnly: true,
  },
  {
    layer: 'breakeven',
    label: 'perp-chart-break-even-price',
    hint: 'perp-chart-break-even-price-hint',
  },
  {
    layer: 'tpsl',
    label: 'perp-chart-tpsl',
    hint: 'perp-chart-tpsl-hint',
  },
  { layer: 'fills', label: 'perp-chart-fills', hint: 'perp-chart-fills-hint' },
  {
    layer: 'highLow',
    label: 'perp-chart-high-low',
    hint: 'perp-chart-high-low-hint',
  },
  {
    layer: 'bidAskLabels',
    label: 'perp-chart-bid-ask-labels',
    hint: 'perp-chart-bid-ask-labels-hint',
  },
  {
    layer: 'bidAskLines',
    label: 'perp-chart-bid-ask-lines',
    hint: 'perp-chart-bid-ask-lines-hint',
  },
  {
    layer: 'symbolWatermark',
    label: 'perp-chart-symbol-watermark',
    hint: 'perp-chart-symbol-watermark-hint',
  },
  {
    layer: 'paperWatermark',
    label: 'paper-chart-watermark-toggle',
    hint: 'paper-chart-watermark-toggle-hint',
    paperOnly: true,
  },
];

/** Where the dialog is opened from decides which chart rows apply */
export interface TradeSettingsChartContext {
  /**
   * Small-screen chart (#1050 / #949): read-only lines, so the desktop-only
   * rows go and the sheet-only ones come in
   */
  sheet: boolean;
  /** The mounted chart's visibility bridge; absent = those two rows hidden */
  visibility?: ChartVisibility | undefined;
  /**
   * False on a chart nothing is traded from (the Markets page, #2273): only
   * 图表 (Chart) — its display rows, no trading or position / order layers —
   * and 快捷键 (Shortcuts). Absent = the trading pages' four tabs
   */
  trading?: boolean;
  /** The mounted chart's shortcuts bridge; absent = the button is disabled */
  shortcuts?: ChartShortcuts | undefined;
}

/**
 * 交易设置 (Trade settings, #1817, Discussion #1816): every trading
 * preference in one dialog with four tabs, 图表 / 订单 / 快捷键 / 预设
 * (Chart / Orders / Shortcuts / Presets). It replaced two drawers — the
 * order panel's trade settings and the chart toolbar's chart settings —
 * that had grown copies of each other (the quick-trade toggle, three chart
 * confirmations): each setting now appears exactly once, and both gears
 * open this dialog, landing on the tab their side is about.
 *
 * Only placement changed: every row reads and writes the same store as
 * before, so storage, sync and behavior are untouched.
 *
 * ModalSheet rather than a Radix Sheet: it is the app's dialog shell —
 * centered on wide screens, a bottom sheet on phones, portaled into the
 * small-screen chart's host. `dismissible` (Esc / a press outside closes
 * it), as the drawers it replaced were: every row applies the moment it
 * changes, so there is nothing to lose. An Esc or press aimed at an open
 * Select or the confirmation risk notice goes to that layer first
 * (modal-sheet.tsx's radixLayerOpen).
 */
export function TradeSettingsDialog({
  initialTab,
  chart,
  onClose,
}: {
  initialTab: TradeSettingsTab;
  chart: TradeSettingsChartContext;
  onClose: () => void;
}) {
  const tabs: readonly TradeSettingsTab[] =
    chart.trading === false ? WATCH_TABS : TRADE_SETTINGS_TABS;
  const [tab, setTab] = useState<TradeSettingsTab>(
    tabs.includes(initialTab) ? initialTab : 'chart',
  );
  /**
   * The shortcuts list is recording a chord or searching by key (#1820):
   * those take every key, Esc included, and this sheet's own Esc listener
   * would run first and close it mid-record — same guard as the chart's
   * standalone shortcuts dialog
   */
  const [shortcutsBusy, setShortcutsBusy] = useState(false);
  /**
   * The tab row was last used by pointer / touch (#1828): no focus ring
   * then. Radix's TabsTrigger calls `focus()` itself on mousedown (Safari
   * doesn't focus a button on click, so it does it by hand), and a focus
   * from script is `:focus-visible` in WebKit unless the previous focus came
   * from a click — which in Safari it never does. So every click or tap on a
   * tab drew the full keyboard ring (border + outline + 3px ring) on the
   * macOS PWA and iPad, and `:focus-visible` alone can't tell the two apart.
   * Set on pointerdown (ahead of that mousedown), cleared by any key in the
   * row and when focus leaves it: Tab back in, or an arrow key after a click,
   * shows the keyboard indicator again. Scoped to this dialog: it is the
   * only Tabs in the app, and the primitive's ring is right for keyboard
   */
  const [tabsByPointer, setTabsByPointer] = useState(false);
  return (
    <ModalSheet
      onClose={onClose}
      dismissible={!shortcutsBusy}
      // A fixed height: a height that follows the tab made the tab row jump
      // on every switch (Shortcuts is three lines, Orders a long list) — up
      // and down when centered, and under the thumb on a bottom sheet
      className='h-[85svh] md:h-[min(720px,85svh)] md:w-[520px]'
    >
      <Tabs
        value={tab}
        onValueChange={(v) => {
          const next = tabs.find((x) => x === v);
          if (next) setTab(next);
        }}
        className='min-h-0 flex-1 gap-0'
      >
        <div className={cn(MODAL_HEAD, MODAL_GUTTER, 'pb-3')}>
          {/* pr leaves room for the shell's absolute ✕ */}
          <h2 className='pr-10 font-semibold text-base'>
            {/* A watch-only chart's gear says 图表设置 (Chart settings) */}
            {t(
              chart.trading === false
                ? 'perp-chart-settings'
                : 'perp-trade-settings',
            )}
          </h2>
          <p className='mt-1 text-muted-foreground text-xs'>
            {t('perp-trade-settings-desc')}
          </p>
          <TabsList
            className='mt-3 w-full'
            data-pointer={tabsByPointer ? '' : undefined}
            onPointerDown={() => setTabsByPointer(true)}
            onKeyDown={() => setTabsByPointer(false)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setTabsByPointer(false);
              }
            }}
          >
            {tabs.map((k) => (
              <TabsTrigger key={k} value={k} className={TAB_TRIGGER}>
                {t(TAB_LABEL[k])}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {tab === 'shortcuts' ? (
          // Not in the scrolling body: the list scrolls itself, under a
          // search box that stays put (shortcuts-panel.tsx)
          <TabsContent value='shortcuts' className='flex min-h-0 flex-col'>
            <ShortcutsTab
              shortcuts={chart.shortcuts}
              onBusyChange={setShortcutsBusy}
            />
          </TabsContent>
        ) : (
          // Keyed by tab: a new tab starts at its top, not at the scroll
          // offset of the long confirmation list it replaced. Bottom
          // padding clears the home indicator so the last row is reachable
          <div
            key={tab}
            className={cn(
              MODAL_SCROLL,
              MODAL_GUTTER_SCROLL,
              'pb-[max(1rem,env(safe-area-inset-bottom))]',
            )}
          >
            <TabsContent value='chart'>
              <ChartTab chart={chart} />
            </TabsContent>
            <TabsContent value='orders'>
              <OrdersTab />
            </TabsContent>
            <TabsContent value='presets'>
              <PresetsTab />
            </TabsContent>
          </div>
        )}
      </Tabs>
    </ModalSheet>
  );
}

/**
 * The primitive's focus style is a border, a 1px outline and a 3px ring all
 * in the accent color; here the keyboard indicator is a soft 2px ring only
 * (#1828: visible, but quiet next to the selected tab's own look), and
 * nothing at all after a pointer press (`data-pointer`, see `tabsByPointer`).
 * `border-transparent` only replaces the ring border: the selected tab's
 * dark-theme border is a more specific rule and stays.
 *
 * `outline-none`, not a 0 width: the trigger has `transition-all`, an
 * outline's resting width is `medium` (3px), and `outline-style` flips to
 * solid at once while the width animates down — every focus flashed a 3px
 * outline for the length of the transition. Style none hides it outright
 */
const TAB_TRIGGER = cn(
  'text-xs',
  'focus-visible:border-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
  'group-data-[pointer]/tabs-list:focus-visible:ring-0',
);

function ChartTab({ chart }: { chart: TradeSettingsChartContext }) {
  const id = useId();
  const { sheet, visibility } = chart;
  const trading = chart.trading !== false;
  const layers = usePerpChartLayers();
  const shown = useSyncExternalStore(
    (visibility ?? NO_VISIBILITY).subscribe,
    (visibility ?? NO_VISIBILITY).snapshot,
  );
  const setLayer = useUiStore((s) => s.setPerpChartLayer);
  const applies = (r: LayerRow) =>
    (!r.paperOnly || BRAND.paper) && (sheet ? !r.desktopOnly : !r.sheetOnly);
  const layerRow = (r: LayerRow) => (
    <div key={r.layer} className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={`${id}-${r.layer}`}
        label={t(r.label)}
        help={t(r.hint)}
      />
      <Switch
        id={`${id}-${r.layer}`}
        checked={layers[r.layer]}
        onCheckedChange={(on) => setLayer(r.layer, on)}
      />
    </div>
  );
  return (
    <>
      {/* Quick trade (#1040): on small-screen portrait too (2026-10-18,
          pinned under the chart, always confirms); one toggle for both */}
      {trading ? (
        <SettingsGroup title={t('perp-trade-settings-chart-trading')}>
          <QuickTradeToggleRow id={`${id}-quick-trade`} />
          {/* Draft line for chart-picked orders (#1839, moved here from the
              confirmation list): desktop mouse only — a touch pick always
              gets the dialog — so not on the small-screen chart */}
          {sheet ? null : <ChartPickLineToggleRow id={`${id}-pick-line`} />}
          {TRADING_LAYER_ROWS.filter(applies).map(layerRow)}
        </SettingsGroup>
      ) : null}
      <SettingsGroup title={t('perp-trade-settings-chart-display')}>
        {shown && visibility
          ? VISIBILITY_ROWS.map((r) => (
              <div
                key={r.kind}
                className='flex items-center justify-between gap-4 py-3'
              >
                <SettingLabel
                  htmlFor={`${id}-${r.kind}`}
                  label={t(r.label)}
                  help={t(r.hint)}
                />
                {/* Disabled when there are none: it'd be on, but toggling
                    would have nothing to hide */}
                <Switch
                  id={`${id}-${r.kind}`}
                  checked={shown[r.kind] !== 'hidden'}
                  disabled={shown[r.kind] === 'empty'}
                  onCheckedChange={(on) => visibility.set(r.kind, on)}
                />
              </div>
            ))
          : null}
        {/* A watch-only chart draws none of the trading layers (orders,
            positions, fills…): its one display layer is the watermark */}
        {DISPLAY_LAYER_ROWS.filter((r) =>
          trading ? applies(r) : WATCH_LAYERS.has(r.layer),
        ).map(layerRow)}
        {/* The favorites bar (#1765): the desktop also has the ☆ at the
            bottom of the drawing toolbar; the small-screen chart has no
            such toolbar, this is its switch. Per device — its help says so */}
        <FavoritesBarToggleRow id={`${id}-favorites-bar`} />
        <IndicatorsAboveToggleRow id={`${id}-indicators-above`} />
      </SettingsGroup>
    </>
  );
}

/**
 * Show / hide the floating favorite drawing tools bar (#1765). Same flag as
 * the ☆ in the drawing toolbar (`stores/ui`, per device)
 */
function FavoritesBarToggleRow({ id }: { id: string }) {
  const shown = useUiStore((s) =>
    favoritesBarShown(s.perpDrawingFavoritesBarShown),
  );
  const setShown = useUiStore((s) => s.setPerpDrawingFavoritesBarShown);
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-chart-favorites-bar')}
        help={t('perp-chart-favorites-bar-hint')}
      />
      <Switch id={id} checked={shown} onCheckedChange={setShown} />
    </div>
  );
}

/**
 * Indicators above / below the candles (`lib/vela/indicator-stacking.ts`).
 * Per device (`stores/ui`); every basic chart on the page follows it
 */
function IndicatorsAboveToggleRow({ id }: { id: string }) {
  const on = useUiStore((s) => s.perpIndicatorsAboveCandles === true);
  const setOn = useUiStore((s) => s.setPerpIndicatorsAboveCandles);
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-chart-indicators-above')}
        help={t('perp-chart-indicators-above-hint')}
      />
      <Switch id={id} checked={on} onCheckedChange={setOn} />
    </div>
  );
}

/**
 * Confirmations (#1039), then feedback: the fill sound (lib/fill-sound.ts)
 * and the price alert sound (lib/sounds.ts, #2021), and on an iPhone / iPad
 * whether they still play in silent mode. Only confirmation and feedback live here (#1828): the
 * slippage moved to Presets with the other values orders pick up by default
 */
function OrdersTab() {
  const id = useId();
  return (
    <>
      <section className='pt-1'>
        <ConfirmSettingsHeader />
        <ConfirmSettingsList />
      </section>
      <SettingsGroup title={t('perp-trade-settings-feedback')}>
        <FillSoundToggleRow id={`${id}-fill-sound`} />
        <AlertSoundToggleRow id={`${id}-alert-sound`} />
        <TpslSoundToggleRow id={`${id}-tpsl-sound`} />
        <SilentModeSoundRow id={`${id}-silent-mode-sound`} />
      </SettingsGroup>
    </>
  );
}

/**
 * Lazy: the list reads chart-keys.ts, which imports Vela itself (~1MB, the
 * chart is lazy for that reason), and this dialog opens from the order
 * panel too. The list only shows with a basic chart mounted, so by then
 * Vela is loaded and this chunk is small
 */
const ShortcutsPanel = lazy(() =>
  import('@/lib/vela/shortcuts-panel').then((m) => ({
    default: m.ShortcutsPanel,
  })),
);

const NO_SHORTCUTS = {
  subscribe: () => () => {},
  workspace: () => null,
};

/**
 * The chart's shortcuts list itself (#1820; #1809 for the list,
 * shortcuts-panel.tsx — the same component as the chart's standalone
 * dialog, not a copy). It lists and rebinds the live keymap of the mounted
 * basic chart, read off the chart's bridge (chart-shortcuts.ts
 * `workspace()`), so rebinding here takes the same overrides path
 * (`prefs:v1.shortcutOverrides`, follows the account). From the order panel
 * with TradingView or no chart on screen there is no keymap to list: the
 * tab says why instead of showing an empty list
 */
function ShortcutsTab({
  shortcuts,
  onBusyChange,
}: {
  shortcuts: ChartShortcuts | undefined;
  onBusyChange: (busy: boolean) => void;
}) {
  const bridge = shortcuts ?? NO_SHORTCUTS;
  const ws = useSyncExternalStore(bridge.subscribe, bridge.workspace);
  const intro = (
    <p className='mb-3 text-muted-foreground text-xs leading-relaxed'>
      {t('perp-trade-settings-shortcuts-desc')}
    </p>
  );
  if (!ws) {
    return (
      <div
        className={cn(
          MODAL_SCROLL,
          MODAL_GUTTER_SCROLL,
          'pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]',
        )}
      >
        {intro}
        <p className='text-faint text-xs'>
          {t('perp-trade-settings-shortcuts-no-chart')}
        </p>
      </div>
    );
  }
  return (
    <Suspense fallback={null}>
      <ShortcutsPanel
        keymap={ws.keymap}
        i18n={ws.i18n}
        header={intro}
        headClassName='pt-1 md:pt-1'
        onBusyChange={onBusyChange}
      />
    </Suspense>
  );
}

/**
 * Presets: what an order picks up by default (#1828), in three groups — the
 * chart draft line's stop-loss & sizing (#1818), the `+TP` split share, and
 * a stop limit's slippage with the chart orders' TTL. The split share and the slippage used to sit in
 * Chart and Orders; they moved here because they are this kind of value, and
 * only their place changed: the same rows read and write the same stores.
 * The TP/SL strategies summary that used to lead this tab went too: the
 * strategies are managed on their own page (settings › TP/SL strategies),
 * and a read-only list of them here was neither a preset nor editable
 */
function PresetsTab() {
  const id = useId();
  return (
    <>
      <SettingsGroup
        title={t('perp-trade-settings-draft-risk')}
        desc={t('perp-trade-settings-draft-risk-desc')}
      >
        <DraftRiskSettings id={`${id}-draft-risk`} />
      </SettingsGroup>
      {/* `+TP` drag-out split share (#1432): follows the account in
          `prefs:v1`. On small screens too — it's an account setting, and
          the small-screen split (#1434) reads the same value */}
      <SettingsGroup title={t('perp-trade-settings-drag-tp')}>
        <TpSplitRatioRow id={`${id}-split-ratio`} />
      </SettingsGroup>
      {/* Slippage (#1166): how far past its trigger a stop limit rests
          its limit; market orders go out as the exchanges' native market
          orders and don't use it. Then how long a chart-placed limit /
          stop may stay unfilled. `trade:v1`, follows the account */}
      <SettingsGroup title={t('perp-trade-settings-execution')}>
        <SlippageSettingRow id={`${id}-slippage`} />
        <PendingOrderTtlRow id={`${id}-order-ttl`} />
      </SettingsGroup>
    </>
  );
}

/** The `+TP` split share (#1432), `prefs:v1.tpSplitPct` */
function TpSplitRatioRow({ id }: { id: string }) {
  const splitPct = usePerpTpSplitPct();
  const setSplitPct = useUiStore((s) => s.setPerpTpSplitPct);
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <SettingLabel
        htmlFor={id}
        label={t('perp-chart-split-ratio')}
        help={t('perp-chart-split-ratio-hint')}
      />
      <Select
        value={String(splitPct)}
        onValueChange={(v) => setSplitPct(resolveTpSplitPct(Number(v)))}
      >
        <SelectTrigger id={id} className='w-20 shrink-0 font-mono text-xs'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align='end'>
          {TP_SPLIT_PCTS.map((p) => (
            <SelectItem key={p} value={String(p)} className='font-mono text-xs'>
              {p}%
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

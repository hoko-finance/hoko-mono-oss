/**
 * Frontend-side guard for the **carrier decision** of TP/SL attached to plan
 * orders (internal plan "Perp Plan Order Platform Tpsl Plan" §4 / §7).
 *
 * ## What it guards against
 * The carrier decision determines what the user reads and which dialog
 * opens:
 * - Judged native but actually went through the platform → the form doesn't
 *   show the "由 Hoko 承接、有约 1 分钟延迟" (handled by Hoko, about 1 minute
 *   of delay) line, the "计划委托" (plan order) column doesn't show the
 *   "平台" (platform) badge, and the two numbers in that cell look as if read
 *   back from the exchange;
 * - Judged platform but actually native → OKX's single-tier protection gets a
 *   pointless delay note, and the otherwise usable edit-price pencil is
 *   replaced with a "go elsewhere to edit".
 *
 * The decision itself is `perpTpslCarrier` in `@hoko/schemas`, **the
 * single copy shared by frontend and backend** across every perp path (#1477;
 * unit tests in packages/schemas/src/perp.test.ts). This guards "the frontend really uses
 * it", rather than someone someday hand-copying an `execution === 'staged'`
 * into a component for convenience — which is the whole reason the function
 * was put into schemas.
 *
 * ## Why read source instead of running the function
 * The `@/` alias in `apps/web/src/lib/perp-orders.ts` can't be resolved under
 * the repo-root `bun test` (web has no test setup; same approach as
 * `perp-protection-fail-closed.test.ts` takes for the web side). Mocking the
 * whole `@/` chain would just run a pile of fake modules, proving nothing.
 */
import { describe, expect, test } from 'bun:test';

async function read(rel: string): Promise<string> {
  return Bun.file(new URL(`../${rel}`, import.meta.url)).text();
}

/**
 * Code shapes appearing in comments don't count as "still written in code"
 * (same as perp-protection-fail-closed)
 */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const LIB = 'apps/web/src/lib/perp-orders.ts';
const PANEL = 'apps/web/src/components/perp-order-panel.tsx';

/**
 * The loss unit (#1972) carries a one-off stop + TP that is not the
 * dropdown's strategy, so `planTpslCarrier` never asked about it and a Bitget
 * plan order placed from the form said nothing of the platform gap (#1976).
 */
describe('the loss unit’s legs on a plan order get a carrier too (#1976)', () => {
  test('perpPlanLossLegsCarrier delegates to the same schemas verdict', async () => {
    const lib = code(await read(LIB));
    const fn = lib.slice(
      lib.indexOf('export function perpPlanLossLegsCarrier'),
    );
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('perpTpslCarrier(');
    expect(body).toContain('canAmendPlanAttachedTpsl(exchange)');
    expect(body).not.toMatch(/['"]bitget['"]/);
  });

  test('the form asks it under the loss unit, and the chart pick no longer hard-codes the exchange', async () => {
    const panel = code(await read(PANEL));
    const at = panel.indexOf('const planTpslCarrier');
    const decl = panel.slice(at, panel.indexOf(';', at));
    expect(decl).toContain('lossUnit');
    expect(decl).toContain('perpPlanLossLegsCarrier(exchange)');
    const pick = code(
      await read('apps/web/src/components/perp-chart-pick-order.tsx'),
    );
    expect(pick).toContain("perpPlanLossLegsCarrier(exchange) === 'platform'");
    expect(pick).not.toMatch(/exchange === ['"]bitget['"]/);
  });
});

describe('the frontend carrier decision has a single implementation', () => {
  test('perpPlanTemplateCarrier delegates to @hoko/schemas and does not judge staged/trailing itself', async () => {
    const src = code(await read(LIB));
    const fn = src.slice(
      src.indexOf('export function perpPlanTemplateCarrier'),
      src.indexOf('PERP_PLAN_PLATFORM_TPSL_HINT'),
    );
    expect(fn).toContain('perpTpslCarrier(');
    expect(
      /execution === '(staged|trailing)'/.test(fn),
      '载体判定又在前端手抄了一遍。两处各写一份必然漂移，而漂移的表现是' +
        '「徽标说原生、保护其实在平台」（或反过来），改单时点开的还是另一个' +
        '载体的弹窗。请用 @hoko/schemas 的 perpTpslCarrier。',
    ).toBe(false);
  });

  /**
   * "Can this exchange's plan orders carry native attachments" used to have a
   * separate `PLAN_TPSL_EXCHANGES` constant in the panel. It says the same
   * thing as schemas' `canAmendPlanAttachedTpsl`, and keeping two copies costs
   * exactly what's described above — when integrating a new exchange,
   * forgetting either one raises no error.
   */
  test('the panel no longer maintains its own list of exchanges that "support native attach"', async () => {
    const src = code(await read(PANEL));
    expect(src).not.toContain('PLAN_TPSL_EXCHANGES');
  });
});

describe('the three "plan orders do not yet support…" lines no longer hold and must not reappear', () => {
  test.each([LIB, PANEL])('%s', async (rel) => {
    const src = await read(rel);
    for (const s of [
      '计划委托暂不支持分批止盈止损',
      '计划委托暂不支持移动止盈止损',
      '计划委托暂不支持保本止损',
      // Note plan_tpsl_not_supported's copy ("该交易所的计划委托暂不支持附带止盈
      // 止损，请去掉策略后重试" (this exchange's plan orders don't support
      // attached TP/SL yet; remove the strategy and retry)) is **not** counted:
      // that code is kept per the plan — its remaining meaning is "the
      // exchange can't place native and the template can't be lowered to the
      // platform either", for which that sentence still holds
    ]) {
      expect(
        src.includes(s),
        `${rel} 里还写着「${s}」。计划委托现在支持这三种形态（原生挂不出的由 ` +
          'Hoko 平台腿承接），这句话已经是假的——而它出现在下拉的灰字里，' +
          '用户会直接放弃这个策略。',
      ).toBe(false);
    }
  });

  /**
   * The rejection codes themselves are **not deleted**
   * (`plan_tpsl_not_supported` and the three execution rejections still exist
   * on the server, just unreachable on the normal path): deleting the entries
   * would show users a raw code if a defensive branch ever really fires. This
   * pins "the codes remain, the wording changed".
   */
  test('the rejection code entries remain, but the copy no longer claims "plan orders are not supported"', async () => {
    const src = await read(LIB);
    for (const codeName of [
      'staged_execution',
      'trailing_execution',
      'breakeven_requires_platform',
      'plan_tpsl_not_supported',
    ]) {
      expect(src).toContain(`${codeName}:`);
    }
  });
});

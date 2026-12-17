import { decimal, tpslCancelResult } from '@hoko/schemas';
import { z } from '@hono/zod-openapi';
import type { TpslFail } from './tpsl-amend';

/**
 * Shared by the TP/SL endpoints of routes/options.ts and the trigger-order
 * amend of routes/positions.ts (#1489): the error body and the 409 / 422 /
 * 503 declarations. Moved out of routes/options.ts when the amend of a
 * platform leg gained `PATCH /positions/trigger-orders/{conditionalOrderId}`:
 * two route files declaring the same body by hand drift one field at a time,
 * and the frontend reads `currentRevision` / `inFlight` off whichever route
 * answered.
 */

const upstreamError = z.object({ error: z.string() });

/**
 * Error body for tpsl endpoints: besides error it must carry **actionable
 * context** — the list of in-flight child orders (the user needs to know
 * which orders are in the way), the current revision (frontend refreshes and
 * retries), and per-order state (to see why it couldn't go through when a
 * gate blocks).
 */
export const tpslErrorBody = z.object({
  error: z.string(),
  inFlight: tpslCancelResult.shape.inFlight.optional(),
  currentRevision: z.number().int().optional(),
  orders: z
    .array(z.object({ localOrderId: z.uuid(), filledBaseQty: decimal }))
    .optional(),
  /**
   * For `position_partially_foreign`, the position quantity that can't be
   * explained (same basis as the perps routes)
   */
  foreignBaseQty: z.string().optional(),
});

export function tpslErrorBodyOf(
  r: TpslFail & {
    orders?: { localOrderId: string; filledBaseQty: string }[];
    foreignBaseQty?: string;
  },
): z.infer<typeof tpslErrorBody> {
  return {
    error: r.error,
    ...(r.inFlight ? { inFlight: r.inFlight } : {}),
    ...(r.currentRevision !== undefined
      ? { currentRevision: r.currentRevision }
      : {}),
    ...(r.orders ? { orders: r.orders } : {}),
    ...(r.foreignBaseQty ? { foreignBaseQty: r.foreignBaseQty } : {}),
  };
}

export const tpslErrorResponse = {
  description:
    '业务拒绝：exchange_attached_tpsl（保护挂在交易所侧，平台侧不可接管/取消）、tpsl_already_active、order_not_open_or_filled、position_gone、position_lots_ambiguous（本地开仓单解释不了当前仓位）、scope_not_available、template_* 等',
  content: { 'application/json': { schema: upstreamError } },
};

export const tpslConflictResponse = {
  description:
    '冲突：tpsl_legs_in_flight（止盈/止损委托已挂出在途，响应带逐单清单；带 cancelInFlight=true 可连子单一起撤）、tpsl_leg_triggering（腿刚触发、代发委托尚未落库，此刻任何判定都是假象，等几秒重试）、revision_conflict（腿已被改过，附 currentRevision）、close_in_progress / tpsl_order_busy（该合约有平仓或另一笔 tpsl 编排在途）、lock_lost（循环中途锁失守，已处理部分保持不变）、position_protection_active（期权仓位已按整个仓位管理止盈止损，#1492：改 / 撤经 PUT /options/positions/protection）',
  content: { 'application/json': { schema: tpslErrorBody } },
};

export const tpslLockUnavailableResponse = {
  description:
    '锁服务不可用：tpsl 编排一律 fail-closed（补挂/换绑不是离场动作，宁可让用户重试，也不在平仓与建腿之间开窗口）',
  content: { 'application/json': { schema: upstreamError } },
};

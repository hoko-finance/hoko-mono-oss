import { schema } from '@hoko/db';
import {
  deriveTemplateFlags,
  normalizeRuleOffsets,
  optionAdhocTemplateCreate,
  optionStrategyOfTemplateRow,
  perpAdhocTemplateCreate,
  perpTriggerPriceType,
  type TpslTemplate,
  type TpslTemplateUpsert,
  tpslTemplate,
  tpslTemplateUpsert,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { and, count, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  adhocQuotaExhausted,
  MAX_ADHOC_TEMPLATES_PER_24H,
} from '../lib/adhoc-template-quota';
import { db } from '../lib/db';
import {
  abandonPropagationRun,
  createPropagationRun,
  getPropagationRun,
  listInflightOrders,
  type PropagateFail,
  retryPropagationRun,
} from '../lib/tpsl-propagate';
import {
  customStrategyOf,
  templateStrategyColumns,
} from '../lib/tpsl-strategy-write';
import { ensureUser } from '../lib/users';
import {
  validationDefaultHook,
  validationErrorResponse,
} from '../lib/validation-error';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

const { tpslTemplates } = schema;

/**
 * Error body for propagation endpoints: carries actionable context (current
 * version / running runId)
 */
function propagateErrorOf(r: PropagateFail) {
  return {
    error: r.error,
    ...(r.currentVersion !== undefined
      ? { currentVersion: r.currentVersion }
      : {}),
    ...(r.runId ? { runId: r.runId } : {}),
  };
}

/**
 * Per-user template cap: guards against DB spam; normal use never gets close
 */
const MAX_TEMPLATES = 50;

/**
 * Audit L16: the cap is checked inside the transaction and rolled back via a
 * sentinel error, translated to 409 outside the transaction.
 * A plain Error would be swallowed by the 500 fallback above, hence a
 * dedicated type.
 */
class TooManyTemplatesError extends Error {}
/**
 * Internal marker for a CAS / affected-row miss inside a transaction: uses an
 * exception to roll back the whole transaction (see PUT / setDefault)
 */
class TemplateCasMiss extends Error {}

const idParam = z.object({ id: z.uuid() });
const notFoundBody = z.object({ error: z.literal('not_found') });
const okBody = z.object({ ok: z.literal(true) });

/**
 * Audit A4: validation failures must say which rule failed.
 *
 * The server's risk rules are stricter than the frontend form (e.g. "R:R
 * take-profit + trailing stop" passes the frontend but is rejected by the
 * server); when the framework's raw ZodError body came back, the frontend
 * always rendered it as "保存模板失败，请稍后重试" (Failed to save template,
 * please retry later), leaving users stuck in a loop that never succeeds on
 * retry and never shows why.
 *
 * The mechanism moved to `lib/validation-error.ts` (#317: the order routes
 * hit the same thing, and worse there — the frontend read error as a code
 * and printed "交易所暂时不可用（[object Object]）" (Exchange temporarily
 * unavailable)).
 * Only **this route's own field vocabulary** stays here.
 */

/**
 * zod issue path → field name users understand (falls back to the raw path)
 */
const FIELD_LABEL: Record<string, string> = {
  name: '模板名称',
  scope: '适用品类',
  mode: '适用模式',
  takeProfit: '止盈',
  stopLoss: '止损',
  breakevenAfterTp: '保本止损',
  triggerType: '触发方式',
  triggerPriceSource: '触发价格源',
  execution: '执行方式',
  value: '触发值',
  stages: '阶梯档位',
  trailingOffset: '回调幅度',
  limitOffset: '限价偏移',
  id: '模板 ID',
  // Rule-list format (@hoko/schemas rules-schema.ts)
  rules: '规则',
  optionRules: '规则',
  triggerPriceType: '触发价类型',
  tpTriggerPriceType: '止盈触发价类型',
  slTriggerPriceType: '止损触发价类型',
  kind: '规则类型',
  side: '规则方向',
  basis: '触发条件口径',
  ratio: '平仓比例',
  exec: '执行方式',
  offsetPct: '限价偏移',
  actBasis: '激活条件口径',
  act: '激活幅度',
  cbMode: '回调口径',
  cb: '回调幅度',
};

const templateJson = {
  content: { 'application/json': { schema: tpslTemplate } },
};
const notFoundResponse = {
  description: '模板不存在或不属于当前用户',
  content: { 'application/json': { schema: notFoundBody } },
};

const listRoute = createRoute({
  method: 'get',
  path: '/',
  responses: {
    200: {
      description: '止盈止损模板列表（设置/风控页管理），默认模板置顶',
      content: { 'application/json': { schema: z.array(tpslTemplate) } },
    },
  },
});

const createTemplateRoute = createRoute({
  method: 'post',
  path: '/',
  request: {
    body: { content: { 'application/json': { schema: tpslTemplateUpsert } } },
  },
  responses: {
    200: { description: '创建成功（version = 1）', ...templateJson },
    400: validationErrorResponse,
    409: {
      description: '模板数量达到上限',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('too_many_templates') }),
        },
      },
    },
  },
});

/**
 * One-off strategy creation count hit the cap (Issue #468, see
 * MAX_ADHOC_TEMPLATES_PER_24H).
 * Same shape as MAX_TEMPLATES: 409 + error code; the codes differ because
 * the frontend says different things — here "too many custom ones today",
 * there "strategy slots are full, delete a few".
 */
const tooManyAdhocResponse = {
  description: `24h 内新建的一次性策略达到上限（${MAX_ADHOC_TEMPLATES_PER_24H}）；同规则复用不计`,
  content: {
    'application/json': {
      schema: z.object({ error: z.literal('too_many_adhoc_templates') }),
    },
  },
};

/**
 * One-off strategy (Issue #444): created when the order panel's "自定义…"
 * (Custom…) dialog is confirmed; the order then carries its id as usual.
 * **Rows are insert-only**, so when the same user submits identical rules
 * the existing row is reused — repeatedly opening the dialog and confirming
 * doesn't add a row each time, and retrying the same submission gets the
 * same id (the idempotency digest includes templateId; a changed id means
 * a different order).
 */
const createAdhocRoute = createRoute({
  method: 'post',
  path: '/adhoc',
  request: {
    body: {
      content: { 'application/json': { schema: perpAdhocTemplateCreate } },
    },
  },
  responses: {
    200: {
      description: '一次性策略（已存在同规则的行则原样返回）',
      ...templateJson,
    },
    400: validationErrorResponse,
    409: tooManyAdhocResponse,
  },
});

/**
 * Option one-off strategy (Issue #455): the option order panel's "自定义…"
 * (Custom…). A separate route from the perp one rather than a union input:
 * the two sides' rule shapes are completely different (rule list vs single
 * leg), and a failed union validation reports "neither branch matches",
 * which users can't read; separated, each reports the first Chinese message
 * from its own validation. Behaves the same as `/adhoc`: insert-only rows,
 * same rules reuse the same row.
 */
const createOptionAdhocRoute = createRoute({
  method: 'post',
  path: '/adhoc/option',
  request: {
    body: {
      content: { 'application/json': { schema: optionAdhocTemplateCreate } },
    },
  },
  responses: {
    200: {
      description: '期权一次性策略（已存在同规则的行则原样返回）',
      ...templateJson,
    },
    400: validationErrorResponse,
    409: tooManyAdhocResponse,
  },
});

/**
 * Row name for one-off strategies: only a data fallback; the frontend
 * doesn't print it (it prints "自定义" (Custom) for adhoc)
 */
const ADHOC_NAME = '自定义';

/**
 * On a dedupe hit, refresh `last_used_at` and fetch the row (#471): the
 * reaper computes the grace period from
 * `coalesce(last_used_at, created_at)`; without the refresh, a one-off
 * strategy created 7 days ago that the dialog just reused could be reaped
 * before the order is placed, and the order reports "strategy not found".
 *
 * `deleted_at is null` is on the UPDATE rather than relying only on the
 * earlier SELECT: if the reaper soft-deletes it between the two steps, no
 * row comes back here and the caller falls through to creating a new one —
 * what it gets is always a live row.
 */
async function touchAdhoc(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  id: string,
): Promise<typeof tpslTemplates.$inferSelect | undefined> {
  const [row] = await tx
    .update(tpslTemplates)
    // DB clock: the reaper's grace comparison uses the DB's now(); don't mix
    // in the process clock
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(tpslTemplates.id, id), isNull(tpslTemplates.deletedAt)))
    .returning();
  return row;
}

const versionConflictBody = z.object({
  error: z.literal('template_version_conflict'),
  currentVersion: z.number().int().optional(),
});
const preconditionBody = z.object({
  error: z.literal('precondition_required'),
  currentVersion: z.number().int().optional(),
});
const propagateErrorBody = z.object({
  error: z.string(),
  currentVersion: z.number().int().optional(),
  runId: z.uuid().optional(),
});
const propagateErrorResponse = {
  description:
    '冲突：template_version_conflict（附当前版本）、propagation_in_progress（附在跑的 runId）、run_not_retryable / run_not_abandonable',
  content: { 'application/json': { schema: propagateErrorBody } },
};

/**
 * Couldn't get `lock:tpsl-propagate` when creating a run: Redis unavailable;
 * **never fail-open**
 */
const lockUnavailableResponse = {
  description: '锁服务暂不可用，请稍后重试（建 run 绝不无锁执行）',
  content: { 'application/json': { schema: propagateErrorBody } },
};

/**
 * Editing a template = **affects new orders only** (in-flight orders
 * untouched). To sync in-flight orders use
 * `POST /{id}/propagate-with-edit` (edit template + create run in one
 * transaction).
 *
 * `expectedVersion` is **required**: it used to blindly write
 * `version + 1`, so two tabs editing concurrently lost updates; and the
 * propagation path's reasoning "rules frozen in the run = rules the user
 * saw" rests entirely on "templates are never blindly written concurrently".
 * **No blind-write path is kept for old clients** — missing it is always
 * 428, and the frontend refreshes and retries. (Not the same thing as the
 * basis→source compatibility window: there a field was renamed; here a
 * correctness precondition is missing.)
 */
const updateTemplateRoute = createRoute({
  method: 'put',
  path: '/{id}',
  request: {
    params: idParam,
    body: {
      content: {
        'application/json': {
          schema: z.intersection(
            tpslTemplateUpsert,
            z.object({ expectedVersion: z.number().int().optional() }),
          ),
        },
      },
    },
  },
  responses: {
    200: {
      description: '编辑成功（version + 1，订单侧按 version 归因历史参数）',
      ...templateJson,
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: {
      description: '模板已被其它地方修改（附当前版本，刷新后重试）',
      content: { 'application/json': { schema: versionConflictBody } },
    },
    428: {
      description: '缺少 expectedVersion（不接受盲写：并发编辑会丢更新）',
      content: { 'application/json': { schema: preconditionBody } },
    },
  },
});

const inflightRoute = createRoute({
  method: 'get',
  path: '/{id}/inflight',
  request: {
    params: idParam,
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      /**
       * Next-page start (inclusive): pass back the cursor from the previous
       * page's response as is
       */
      cursor: z.uuid().optional(),
    }),
  },
  responses: {
    200: {
      description:
        '按当前模板在途的订单（templateId 匹配**且**有 pending/active 的腿）；excluded 逐类给出被排除的笔数；cursor 为下一页起点（含），原样回传到 query.cursor 续页',
      content: {
        'application/json': {
          schema: z.object({
            count: z.number().int(),
            cursor: z.string().optional(),
            orders: z.array(
              z.object({
                localOrderId: z.uuid(),
                symbol: z.string(),
                exchange: z.string(),
                legs: z.number().int(),
              }),
            ),
            excluded: z.object({
              triggered: z.number().int(),
              tpslCanceled: z.number().int(),
              noLegs: z.number().int(),
              exchangeAttached: z.number().int(),
              /**
               * In-flight perp orders: propagation doesn't cover perps yet
               * (audit W-L3); counted truthfully rather than reported as 0
               */
              perpUnsupported: z.number().int(),
            }),
          }),
        },
      },
    },
    404: notFoundResponse,
  },
});

const acceptedBody = z.object({
  runId: z.uuid(),
  templateVersion: z.number().int(),
  items: z.number().int(),
});

/**
 * Edit and sync: edit template + create run in **one transaction**; after
 * 202, an engine worker executes it asynchronously
 */
const propagateWithEditRoute = createRoute({
  method: 'post',
  path: '/{id}/propagate-with-edit',
  request: {
    params: idParam,
    body: {
      content: {
        'application/json': {
          schema: z.intersection(
            tpslTemplateUpsert,
            z.object({ expectedVersion: z.number().int() }),
          ),
        },
      },
    },
  },
  responses: {
    202: {
      description: '已受理：模板已更新且传播 run 已建立，轮询 run 查进度',
      content: { 'application/json': { schema: acceptedBody } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: propagateErrorResponse,
    503: lockUnavailableResponse,
  },
});

/**
 * Propagate a template that's **already edited** (the user first chose "new
 * orders only" and then changed their mind)
 */
const propagateRoute = createRoute({
  method: 'post',
  path: '/{id}/propagate',
  request: {
    params: idParam,
    body: {
      content: {
        'application/json': {
          schema: z.object({ expectedVersion: z.number().int() }),
        },
      },
    },
  },
  responses: {
    202: {
      description: '已受理：传播 run 已建立',
      content: { 'application/json': { schema: acceptedBody } },
    },
    404: notFoundResponse,
    409: propagateErrorResponse,
    503: lockUnavailableResponse,
  },
});

const runProgressRoute = createRoute({
  method: 'get',
  path: '/propagations/{runId}',
  request: {
    params: z.object({ runId: z.uuid() }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }),
  },
  responses: {
    200: {
      description: '传播进度（items 分页；status 见 run 状态机）',
      content: { 'application/json': { schema: z.any() } },
    },
    404: notFoundResponse,
  },
});

const runRetryRoute = createRoute({
  method: 'post',
  path: '/propagations/{runId}/retry',
  request: { params: z.object({ runId: z.uuid() }) },
  responses: {
    200: {
      description:
        '已重新排队（run 与其 failed items 一起置回 pending，worker 消费全部 pending item）',
      content: { 'application/json': { schema: okBody } },
    },
    409: propagateErrorResponse,
  },
});

const runAbandonRoute = createRoute({
  method: 'post',
  path: '/propagations/{runId}/abandon',
  request: { params: z.object({ runId: z.uuid() }) },
  responses: {
    200: {
      description: '已放弃（槽随即释放；之后永久禁止 retry）',
      content: { 'application/json': { schema: okBody } },
    },
    409: propagateErrorResponse,
  },
});

const deleteTemplateRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  request: { params: idParam },
  responses: {
    200: {
      description: '软删除成功（保留行用于订单归因）',
      content: { 'application/json': { schema: okBody } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

const setDefaultRoute = createRoute({
  method: 'post',
  path: '/{id}/default',
  request: { params: idParam },
  responses: {
    200: {
      description: '设为默认（同一用户仅一个默认，DB 部分唯一索引兜底并发）',
      content: { 'application/json': { schema: okBody } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

/**
 * trailingStop / laddered are display slots for list filtering and the order
 * panel, always derived from the rules
 */
/**
 * The derived-flag implementation lives in `@hoko/schemas` (the template CAS
 * update when creating a run needs the same one)
 */
const deriveFlags = (input: TpslTemplateUpsert) => deriveTemplateFlags(input);

/** The row's per-side trigger types that are set and on the enum (#1627) */
function perSideTriggerTypes(row: {
  tpTriggerPriceType: string | null;
  slTriggerPriceType: string | null;
}): Pick<TpslTemplate, 'tpTriggerPriceType' | 'slTriggerPriceType'> {
  const tp = perpTriggerPriceType.safeParse(row.tpTriggerPriceType);
  const sl = perpTriggerPriceType.safeParse(row.slTriggerPriceType);
  return {
    ...(tp.success ? { tpTriggerPriceType: tp.data } : {}),
    ...(sl.success ? { slTriggerPriceType: sl.data } : {}),
  };
}

export function toDto(row: typeof tpslTemplates.$inferSelect): TpslTemplate {
  /**
   * Option rule lists (#1491 phase ②) go out as `optionRules` (the `rules`
   * column of an option row holds them, sources per rule; read as perp
   * `rules` they'd lose the source). The lowered single legs that rode
   * along for web predating `optionRules` were dropped in #1619. A row
   * without a rule list (the retired single-leg format) carries no strategy
   * at all: readers treat it as empty.
   */
  if (row.scope === 'option' && row.rules) {
    const strategy = optionStrategyOfTemplateRow(row);
    return {
      id: row.id,
      name: row.name,
      scope: row.scope,
      mode: row.mode,
      trailingStop: row.trailingStop,
      laddered: row.laddered,
      isDefault: row.isDefault,
      ...(row.adhoc ? { adhoc: true } : {}),
      version: row.version,
      ...(strategy.optionRules ? { optionRules: strategy.optionRules } : {}),
    };
  }
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    mode: row.mode,
    trailingStop: row.trailingStop,
    laddered: row.laddered,
    // Audit A5: selectedByDefault was merged into isDefault and is no longer
    // returned to the frontend
    isDefault: row.isDefault,
    ...(row.adhoc ? { adhoc: true } : {}),
    version: row.version,
    // Rule-list format: both columns come and go together (the writer sets
    // triggerPriceType only when rules is present)
    ...(row.rules
      ? {
          rules: row.rules,
          // The column has a CHECK as backstop; the enum is checked again
          // here so unexpected DB values don't leak to the frontend
          triggerPriceType: perpTriggerPriceType
            .catch('last')
            .parse(row.triggerPriceType),
          // Per-side types (#1627): returned only when set, so an old row's
          // DTO is unchanged; an off-enum value is dropped (the side then
          // reads triggerPriceType, as perpRuleTriggerSources would)
          ...perSideTriggerTypes(row),
        }
      : {}),
  };
}

/**
 * The current user's non-deleted **strategies**.
 *
 * One-off strategies (`adhoc`, Issue #444) don't count: this route's list /
 * edit / delete / set-default / in-flight query / count cap all go through
 * here, so excluding them in one place excludes them everywhere. Their
 * reader is the order path, which fetches directly by id + userId without
 * this predicate.
 */
function mine(userId: string, id?: string) {
  return and(
    eq(tpslTemplates.userId, userId),
    isNull(tpslTemplates.deletedAt),
    eq(tpslTemplates.adhoc, false),
    ...(id ? [eq(tpslTemplates.id, id)] : []),
  );
}

const router = new OpenAPIHono<AuthEnv>({
  // Audit A4: validation failures uniformly return validation_failed + the
  // first issue's Chinese message
  defaultHook: validationDefaultHook(FIELD_LABEL),
});
router.use('*', requireAuth);
router.use(
  '*',
  rateLimit({ windowMs: 60_000, max: 30, methods: ['POST', 'PUT', 'DELETE'] }),
);

/**
 * TP/SL template management (PRD P0): create / edit / delete / set default
 */
export const templatesRoutes = router
  .openapi(listRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const rows = await db.query.tpslTemplates.findMany({
      where: mine(user.id),
      orderBy: (t, { desc }) => [desc(t.isDefault), desc(t.updatedAt)],
    });
    return c.json(rows.map(toDto), 200);
  })
  .openapi(createTemplateRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const input = c.req.valid('json');

    let row: typeof tpslTemplates.$inferSelect;
    try {
      row = await db.transaction(async (tx) => {
        // Audit L16: count and insert must be in the same transaction, after
        // taking a user-level exclusive lock first — with the count outside
        // the transaction, concurrent creates each read 49 and all insert,
        // making the cap meaningless
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${user.id}::text, 0))`,
        );
        const counted = await tx
          .select({ n: count() })
          .from(tpslTemplates)
          .where(mine(user.id));
        if ((counted[0]?.n ?? 0) >= MAX_TEMPLATES) {
          throw new TooManyTemplatesError();
        }
        if (input.isDefault) {
          // Default slots are **per market type** (same basis as the DB
          // partial unique index): only the old default of the same type
          // steps aside; the other type's default strategy is unrelated, and
          // removing it would change another panel on the user's behalf
          await tx
            .update(tpslTemplates)
            .set({ isDefault: false })
            .where(
              and(
                mine(user.id),
                eq(tpslTemplates.isDefault, true),
                eq(tpslTemplates.scope, input.scope),
              ),
            );
        }
        const [created] = await tx
          .insert(tpslTemplates)
          .values({
            userId: user.id,
            name: input.name,
            scope: input.scope,
            mode: input.mode,
            // The rule list is the only write format (#1491)
            ...templateStrategyColumns(input),
            // Audit A5: merged into isDefault; new rows always write false
            selectedByDefault: false,
            isDefault: input.isDefault,
          })
          .returning();
        if (!created) throw new Error('failed to create template');
        return created;
      });
    } catch (e) {
      // Audit L16: over-cap detected in the transaction → 409 (other
      // exceptions still propagate to the 500 fallback)
      if (e instanceof TooManyTemplatesError) {
        return c.json({ error: 'too_many_templates' as const }, 409);
      }
      throw e;
    }
    console.log(`[audit] tpsl-template create user=${user.id} id=${row.id}`);
    return c.json(toDto(row), 200);
  })
  .openapi(createAdhocRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const body = c.req.valid('json');
    // Canonical offsets on write (#1491 phase ②), before the dedupe compare
    const input = { ...body, rules: normalizeRuleOffsets(body.rules) };
    const row = await db.transaction(async (tx) => {
      // Same user-level lock as POST /: two concurrent identical submissions
      // must not each insert a row
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${user.id}::text, 0))`,
      );
      const [same] = await tx
        .select()
        .from(tpslTemplates)
        .where(
          and(
            eq(tpslTemplates.userId, user.id),
            eq(tpslTemplates.adhoc, true),
            isNull(tpslTemplates.deletedAt),
            eq(tpslTemplates.triggerPriceType, input.triggerPriceType),
            // A per-side difference is another strategy (#1627); NULL vs a
            // value must not match either
            sql`${tpslTemplates.tpTriggerPriceType} is not distinct from ${input.tpTriggerPriceType ?? null}`,
            sql`${tpslTemplates.slTriggerPriceType} is not distinct from ${input.slTriggerPriceType ?? null}`,
            // jsonb equality is semantic (key order irrelevant), but array
            // order still counts — different rule order is treated as
            // another copy; an extra row is harmless
            sql`${tpslTemplates.rules} = ${JSON.stringify(input.rules)}::jsonb`,
          ),
        )
        .limit(1);
      const reused = same && (await touchAdhoc(tx, same.id));
      if (reused) return reused;
      // The quota counts only "new creations": placed after dedupe so a
      // submission reusing an old row takes no slot; placed inside the lock
      // so concurrent submissions don't each read 199 and all insert
      if (await adhocQuotaExhausted(tx, user.id)) return null;
      const [created] = await tx
        .insert(tpslTemplates)
        .values({
          userId: user.id,
          name: ADHOC_NAME,
          scope: 'perp',
          mode: 'all',
          rules: input.rules,
          triggerPriceType: input.triggerPriceType,
          tpTriggerPriceType: input.tpTriggerPriceType ?? null,
          slTriggerPriceType: input.slTriggerPriceType ?? null,
          breakevenAfterTp: false,
          selectedByDefault: false,
          isDefault: false,
          adhoc: true,
          ...deriveFlags({
            name: ADHOC_NAME,
            scope: 'perp',
            mode: 'all',
            breakevenAfterTp: false,
            isDefault: false,
            rules: input.rules,
            triggerPriceType: input.triggerPriceType,
          }),
        })
        .returning();
      if (!created) throw new Error('failed to create adhoc template');
      console.log(
        `[audit] tpsl-template adhoc user=${user.id} id=${created.id}`,
      );
      return created;
    });
    if (!row) {
      return c.json({ error: 'too_many_adhoc_templates' as const }, 409);
    }
    return c.json(toDto(row), 200);
  })
  .openapi(createOptionAdhocRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    // Stored as the rule list in the `rules` column (#1491); the schema
    // already refused a single-leg body
    const input = customStrategyOf(c.req.valid('json'));
    const list = JSON.stringify(input.optionRules ?? []);
    const row = await db.transaction(async (tx) => {
      // Same user-level lock as POST /: two concurrent identical submissions
      // must not each insert a row
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${user.id}::text, 0))`,
      );
      const [same] = await tx
        .select()
        .from(tpslTemplates)
        .where(
          and(
            eq(tpslTemplates.userId, user.id),
            eq(tpslTemplates.adhoc, true),
            eq(tpslTemplates.scope, 'option'),
            isNull(tpslTemplates.deletedAt),
            eq(tpslTemplates.breakevenAfterTp, false),
            // A row written before the phase ③ backfill may still carry
            // single legs: it is never the same strategy as a rule list
            isNull(tpslTemplates.takeProfit),
            isNull(tpslTemplates.stopLoss),
            sql`${tpslTemplates.rules} = ${list}::jsonb`,
          ),
        )
        .limit(1);
      const reused = same && (await touchAdhoc(tx, same.id));
      if (reused) return reused;
      // Same basis as the perp one: after dedupe, count inside the lock
      if (await adhocQuotaExhausted(tx, user.id)) return null;
      const base = {
        name: ADHOC_NAME,
        scope: 'option' as const,
        // Usable in both simple and pro mode: this row only follows one
        // specific order, so there's no "cross use" to speak of
        mode: 'all' as const,
        breakevenAfterTp: false,
        rules: input.optionRules ?? [],
        isDefault: false,
      };
      const [created] = await tx
        .insert(tpslTemplates)
        .values({
          userId: user.id,
          ...base,
          selectedByDefault: false,
          adhoc: true,
          ...deriveTemplateFlags(base),
        })
        .returning();
      if (!created) throw new Error('failed to create option adhoc template');
      console.log(
        `[audit] tpsl-template adhoc-option user=${user.id} id=${created.id}`,
      );
      return created;
    });
    if (!row) {
      return c.json({ error: 'too_many_adhoc_templates' as const }, 409);
    }
    return c.json(toDto(row), 200);
  })
  .openapi(updateTemplateRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    const input = c.req.valid('json');

    const existing = await db.query.tpslTemplates.findFirst({
      where: mine(user.id, id),
    });
    if (!existing) return c.json({ error: 'not_found' as const }, 404);

    // Missing expectedVersion is always 428: no blind-write path (see the
    // comment on updateTemplateRoute)
    if (input.expectedVersion === undefined) {
      return c.json(
        {
          error: 'precondition_required' as const,
          currentVersion: existing.version,
        },
        428,
      );
    }
    if (input.expectedVersion !== existing.version) {
      return c.json(
        {
          error: 'template_version_conflict' as const,
          currentVersion: existing.version,
        },
        409,
      );
    }
    const expectedVersion = input.expectedVersion;

    /**
     * A CAS miss **must throw to roll back**; returning null and letting the
     * transaction commit normally is not OK.
     *
     * The transaction's first step is "clear isDefault on all the user's
     * templates" — if the target row's CAS affects 0 rows and it commits
     * anyway, the request is a 409 to the user (nothing changed), yet it has
     * already removed **the default template another concurrent request just
     * set**; the user sees "save conflict" plus the default strategy
     * inexplicably vanishing. Clearing defaults and updating the target row
     * must live and die together.
     */
    const row = await db
      .transaction(async (tx) => {
        // Already the default **with an unchanged market type**: no need to
        // step aside; a default strategy whose type changed must free the
        // **new type's** slot (otherwise it hits the unique index directly
        // when the new type already has a default)
        if (
          input.isDefault &&
          (!existing.isDefault || existing.scope !== input.scope)
        ) {
          await tx
            .update(tpslTemplates)
            .set({ isDefault: false })
            .where(
              and(
                mine(user.id),
                eq(tpslTemplates.isDefault, true),
                eq(tpslTemplates.scope, input.scope),
                ne(tpslTemplates.id, id),
              ),
            );
        }
        const [updated] = await tx
          .update(tpslTemplates)
          .set({
            name: input.name,
            scope: input.scope,
            mode: input.mode,
            // The rule list is the only write format (#1491); a row still
            // carrying legacy legs gets them cleared by this write
            ...templateStrategyColumns(input),
            // Audit A5: merged into isDefault; editing also clears legacy
            // true values
            selectedByDefault: false,
            isDefault: input.isDefault,
            version: sql`${tpslTemplates.version} + 1`,
            updatedAt: new Date(),
          })
          // CAS: of concurrent edits one must fail, rather than the later
          // write silently overwriting the earlier
          .where(
            and(mine(user.id, id), eq(tpslTemplates.version, expectedVersion)),
          )
          .returning();
        // Audit L17: a concurrent soft delete / ownership change affects 0
        // rows, meaning "template no longer exists" rather than a server
        // fault; throwing a 500 would make the frontend report the user's
        // delete as a system error
        if (!updated) throw new TemplateCasMiss();
        return updated;
      })
      .catch((e) => {
        if (e instanceof TemplateCasMiss) return null;
        throw e;
      });
    if (!row) {
      // CAS miss: a concurrent edit (version changed) rather than "template
      // is gone"
      const fresh = await db.query.tpslTemplates.findFirst({
        where: mine(user.id, id),
        columns: { version: true },
      });
      return fresh
        ? c.json(
            {
              error: 'template_version_conflict' as const,
              currentVersion: fresh.version,
            },
            409,
          )
        : c.json({ error: 'not_found' as const }, 404);
    }
    console.log(
      `[audit] tpsl-template update user=${user.id} id=${id} version=${row.version}`,
    );
    return c.json(toDto(row), 200);
  })
  .openapi(inflightRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    const { limit, cursor } = c.req.valid('query');
    const exists = await db.query.tpslTemplates.findFirst({
      where: mine(user.id, id),
      columns: { id: true },
    });
    if (!exists) return c.json({ error: 'not_found' as const }, 404);
    const r = await listInflightOrders(user.id, id, {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    return c.json(r, 200);
  })
  .openapi(propagateWithEditRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    const { expectedVersion, ...edit } = c.req.valid('json');
    const r = await createPropagationRun(user.id, id, {
      expectedVersion,
      edit,
    });
    if (!r.ok) {
      if (r.status === 404) return c.json({ error: 'not_found' as const }, 404);
      if (r.status === 503) return c.json(propagateErrorOf(r), 503);
      return c.json(propagateErrorOf(r), 409);
    }
    // 202: execution isn't in this request (claimed by an engine worker);
    // the frontend polls the run for progress
    return c.json(
      { runId: r.runId, templateVersion: r.templateVersion, items: r.items },
      202,
    );
  })
  .openapi(propagateRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    const { expectedVersion } = c.req.valid('json');
    const r = await createPropagationRun(user.id, id, { expectedVersion });
    if (!r.ok) {
      if (r.status === 404) return c.json({ error: 'not_found' as const }, 404);
      if (r.status === 503) return c.json(propagateErrorOf(r), 503);
      return c.json(propagateErrorOf(r), 409);
    }
    return c.json(
      { runId: r.runId, templateVersion: r.templateVersion, items: r.items },
      202,
    );
  })
  .openapi(runProgressRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { runId } = c.req.valid('param');
    const { limit, offset } = c.req.valid('query');
    const r = await getPropagationRun(user.id, runId, {
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
    if (!r.ok) return c.json({ error: 'not_found' as const }, 404);
    return c.json(r.run, 200);
  })
  .openapi(runRetryRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { runId } = c.req.valid('param');
    const r = await retryPropagationRun(user.id, runId);
    if (!r.ok) return c.json(propagateErrorOf(r), 409);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(runAbandonRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { runId } = c.req.valid('param');
    const r = await abandonPropagationRun(user.id, runId);
    if (!r.ok) return c.json(propagateErrorOf(r), 409);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(deleteTemplateRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');
    const [row] = await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date(), isDefault: false })
      .where(mine(user.id, id))
      .returning();
    if (!row) return c.json({ error: 'not_found' as const }, 404);
    console.log(`[audit] tpsl-template delete user=${user.id} id=${id}`);
    return c.json({ ok: true as const }, 200);
  })
  .openapi(setDefaultRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const { id } = c.req.valid('param');

    const existing = await db.query.tpslTemplates.findFirst({
      where: mine(user.id, id),
    });
    if (!existing) return c.json({ error: 'not_found' as const }, 404);

    // Same as PUT: if the target row isn't updated, **roll back** — otherwise
    // the "clear other defaults" half commits as usual, and the user gets a
    // 404 while actually having no default template left at all
    const marked = await db
      .transaction(async (tx) => {
        /**
         * The target row's market type is **read with a lock inside the
         * transaction**: default slots are per market type (same basis as
         * the DB partial unique index), and scope can be changed by a
         * concurrent PUT — clearing defaults with an old scope read outside
         * the transaction could clear the wrong type and also drop this row
         * into a type that already has a default, hitting the unique index.
         */
        const [target] = await tx
          .select({ scope: tpslTemplates.scope })
          .from(tpslTemplates)
          .where(mine(user.id, id))
          .for('update');
        if (!target) throw new TemplateCasMiss();
        await tx
          .update(tpslTemplates)
          .set({ isDefault: false })
          .where(
            and(
              mine(user.id),
              eq(tpslTemplates.isDefault, true),
              eq(tpslTemplates.scope, target.scope),
              ne(tpslTemplates.id, id),
            ),
          );
        // Audit L17: on a concurrent soft delete this update affects 0 rows;
        // it used to return {ok:true} unconditionally, so the user thought it
        // succeeded while actually having no default template; now an honest
        // 404 by affected rows
        const [row] = await tx
          .update(tpslTemplates)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(mine(user.id, id))
          .returning({ id: tpslTemplates.id });
        if (!row) throw new TemplateCasMiss();
        return row;
      })
      .catch((e) => {
        if (e instanceof TemplateCasMiss) return null;
        throw e;
      });
    if (!marked) return c.json({ error: 'not_found' as const }, 404);
    return c.json({ ok: true as const }, 200);
  });
// Audit A7: there used to be a /:id/compat-check here that always returned
// 501 ("template adapter-layer capability check"). Capability checking
// ended up in the order path: planOptionTpsl / planRulesToSpecs decide
// per leg whether it can be attached on the exchange with the order; legs
// that can't are downgraded to engine platform-side monitoring, and the
// result is returned to the user per leg in the order ack's deferred
// detail. The endpoint was never called by any frontend; keeping it would
// only suggest there's still an unwired path.

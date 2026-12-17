import { describe, expect, test } from 'bun:test';
import {
  optionAdhocTemplateCreate,
  proEntryTrigger,
  TPSL_LEGACY_FORMAT_RETIRED,
  tpslRulesUpsert,
  tpslTemplateUpsert,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  describeZodIssue,
  validationDefaultHook,
  validationErrorResponse,
} from './validation-error';

/**
 * Checks for the validation-failure response.
 *
 * **The most critical one is "`error` must be a string"**: the frontend order
 * layer (option-orders' `unwrapOrder`, perp-orders' `unwrap`) looks up
 * `body.error` as a reject-reason code, while the framework's default body
 * has `error` as a ZodError **object** — the lookup hits `"[object Object]"`,
 * always misses, and ends up printed as "交易所暂时不可用（[object Object]）"
 * (Exchange temporarily unavailable ([object Object])), blaming the exchange
 * for a local validation failure (#317). The assertions here follow that
 * incident's shape one by one.
 *
 * Uses a real schema (`proEntryTrigger`) rather than an ad-hoc one: after
 * #311 removed the `mark` source and made it a `strictObject`, the two
 * requests below are exactly what old PWA bundles send, so this check doubles
 * as a regression test for that migration path.
 */
function appWith(schema: z.ZodType, labels: Record<string, string> = {}) {
  const app = new OpenAPIHono({ defaultHook: validationDefaultHook(labels) });
  const route = createRoute({
    method: 'post',
    path: '/t',
    request: { body: { content: { 'application/json': { schema } } } },
    responses: {
      200: {
        description: 'ok',
        content: {
          'application/json': { schema: z.object({ ok: z.literal(true) }) },
        },
      },
      400: validationErrorResponse,
    },
  });
  return app.openapi(route, (c) => c.json({ ok: true } as const, 200));
}

const LABELS = { source: '触发价格源', price: '触发价' };

async function post(app: ReturnType<typeof appWith>, json: unknown) {
  const res = await app.request('/t', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(json),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe('unified response for validation failures', () => {
  test('enum value out of range (old bundles still send the removed mark source)', async () => {
    const { status, body } = await post(appWith(proEntryTrigger, LABELS), {
      source: 'mark',
      price: '100',
    });
    expect(status).toBe(400);
    // The frontend uses it as a code: **must be a string**, not a ZodError
    // object
    expect(body.error).toBe('validation_failed');
    expect(typeof body.error).toBe('string');
    // Says which field it was
    expect(body.message).toContain('触发价格源');
  });

  test('unknown keys in a strictObject (coexisting basis forms) reject the whole request instead of being silently stripped', async () => {
    const { status, body } = await post(appWith(proEntryTrigger, LABELS), {
      basis: 'mark',
      source: 'index',
      price: '100',
    });
    // Removing the field without strictObject would make this 200 and place an
    // order with source=index — the old client thinks it picked mark price,
    // but the order sits on a different price track
    expect(status).toBe(400);
    expect(body.error).toBe('validation_failed');
  });

  test('valid requests are unaffected by the hook', async () => {
    const { status, body } = await post(appWith(proEntryTrigger, LABELS), {
      source: 'index',
      price: '100',
    });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });

  test('falls back to the raw field name when the glossary lacks an entry, instead of printing empty', async () => {
    const { body } = await post(appWith(proEntryTrigger), {
      source: 'mark',
      price: '100',
    });
    expect(body.message).toContain('source');
  });
});

describe('describeZodIssue', () => {
  test('nested paths are translated segment by segment via the glossary and joined with ·', () => {
    expect(
      describeZodIssue(
        { path: ['entryTrigger', 'source'], message: 'Invalid option' },
        { entryTrigger: '入场触发', source: '触发价格源' },
      ),
    ).toBe('入场触发 · 触发价格源：Invalid option');
  });

  test('root-level issues (empty path) print only the message, without a dangling colon', () => {
    expect(
      describeZodIssue({ path: [], message: 'Unrecognized key: "basis"' }),
    ).toBe('Unrecognized key: "basis"');
  });

  test('array indexes are not part of the field name (the 0 in `legs.0.triggerPrice` is a position, not a field)', () => {
    expect(
      describeZodIssue(
        { path: ['legs', 0, 'triggerPrice'], message: 'Required' },
        { legs: '保护腿', triggerPrice: '触发价' },
      ),
    ).toBe('保护腿 · 触发价：Required');
  });
});

/**
 * #1491 phase ④: a TP/SL strategy body in the retired single-leg format gets
 * one stable code in `error`, on every write route (they all validate with
 * `tpslTemplateUpsert` / `tpslRulesUpsert`); any other validation failure
 * keeps `validation_failed`. Only codes the hook lists pass through.
 */
describe('stable reject code: the retired single-leg TP/SL format', () => {
  const tpl = {
    name: 't',
    scope: 'option',
    mode: 'all',
    isDefault: false,
    breakevenAfterTp: false,
  };
  const leg = {
    triggerType: 'market_trigger',
    execution: 'market',
    value: '5',
  };

  test('a template body with legs → 400 tpsl_legacy_format_retired, with a message', async () => {
    for (const body of [
      { ...tpl, takeProfit: leg },
      { ...tpl, scope: 'perp', stopLoss: leg },
      { ...tpl, breakevenAfterTp: true },
    ]) {
      const res = await post(appWith(tpslTemplateUpsert), body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(TPSL_LEGACY_FORMAT_RETIRED);
      expect(String(res.body.message)).toContain('单腿止盈止损格式已停用');
    }
  });

  test('custom rules and the option adhoc entry: the same code', async () => {
    for (const schema of [tpslRulesUpsert, optionAdhocTemplateCreate]) {
      const res = await post(appWith(schema), {
        stopLoss: leg,
        breakevenAfterTp: false,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(TPSL_LEGACY_FORMAT_RETIRED);
    }
  });

  test('a rule-list body that fails validation stays validation_failed', async () => {
    const res = await post(appWith(tpslTemplateUpsert), {
      ...tpl,
      optionRules: [
        {
          kind: 'fixed',
          side: 'sl',
          basis: 'change',
          value: '150',
          ratio: '100',
          exec: 'market',
        },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
  });

  test('a code the hook does not list never leaks out as `error`', async () => {
    const schema = z.object({ a: z.string() }).superRefine((_v, ctx) => {
      ctx.addIssue({
        code: 'custom',
        message: 'x',
        params: { code: 'some_library_code' },
      });
    });
    const res = await post(appWith(schema), { a: 'b' });
    expect(res.body.error).toBe('validation_failed');
  });
});

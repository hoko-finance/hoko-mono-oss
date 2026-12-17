import { schema } from '@hoko/db';
import {
  CHART_STATE_MAX_BYTES,
  CHART_STATES_MAX,
  chartStates,
  createWatchlistGroupRequest,
  moveWatchlistItemRequest,
  parseChartStateKeys,
  perpWatchlist,
  renameWatchlistGroupRequest,
  reorderWatchlistGroupsRequest,
  reorderWatchlistRequest,
  setChartStateRequest,
  setChartStateResponse,
  setUserLanguageRequest,
  setWatchlistItemRequest,
  userLang,
  userPreferences,
  WATCHLIST_GROUPS_MAX,
  WATCHLIST_MAX,
  watchlistChangedResponse,
} from '@hoko/schemas';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { bodyLimit } from 'hono/body-limit';
import { readChartStates, writeChartState } from '../lib/chart-states';
import { db } from '../lib/db';
import { ensureUser } from '../lib/users';
import {
  createWatchlistGroup,
  deleteWatchlistGroup,
  moveWatchlistItem,
  readWatchlist,
  renameWatchlistGroup,
  reorderWatchlist,
  reorderWatchlistGroups,
  setWatchlistItem,
} from '../lib/watchlist';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

const { users } = schema;

/**
 * Account-level preferences (UI language, watchlist contracts), a route of
 * its own rather than stuffed into `/onboarding`: onboarding is about
 * one-time gates such as "newbie tasks and terms", whereas preferences are
 * long-lived, changeable settings.
 *
 * Why language must live on the account rather than in browser localStorage:
 * push and Telegram are sent **by the server**, possibly when the user has no
 * page open at all, so the server can only take the language from the
 * account (see resolveUserLang in @hoko/notifications).
 *
 * Why the watchlist is on the account too: a phone PWA and a desktop are two
 * devices, and the watchlist is the textbook "must still be there on another
 * device" data; in localStorage, stars tapped on the phone wouldn't show on
 * the computer.
 *
 * Chart drawings / indicators (#1006) likewise: in #972 they lived in
 * localStorage and were lost on switching devices. The value is Vela's
 * document verbatim; only the key's shape and size are checked here
 * (schemas' chartStateKey / chartStateValue).
 */

const getRoute = createRoute({
  method: 'get',
  path: '/',
  responses: {
    200: {
      description: '账号级偏好；lang 为 null 表示从没设置过',
      content: { 'application/json': { schema: userPreferences } },
    },
  },
});

const setLanguageRoute = createRoute({
  method: 'put',
  path: '/language',
  request: {
    body: {
      content: { 'application/json': { schema: setUserLanguageRequest } },
    },
  },
  responses: {
    200: {
      description: '语言已保存（幂等）',
      content: { 'application/json': { schema: userPreferences } },
    },
  },
});

/** 404 of the watchlist writes that name a group (#2276) */
const groupNotFound = z.object({
  error: z.literal('watchlist_group_not_found'),
});

const getWatchlistRoute = createRoute({
  method: 'get',
  path: '/watchlist',
  responses: {
    200: {
      description:
        '自选合约（跨交易所；未手动排过的按收藏时间倒序在前，排过的按手动顺序在后）',
      content: { 'application/json': { schema: perpWatchlist } },
    },
  },
});

const setWatchlistItemRoute = createRoute({
  method: 'put',
  path: '/watchlist',
  request: {
    body: {
      content: { 'application/json': { schema: setWatchlistItemRequest } },
    },
  },
  responses: {
    200: {
      description: '已收藏 / 已取消（幂等），返回变更后的整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    404: {
      description: '要加入的分组不存在（可能刚在别的设备上删掉）',
      content: { 'application/json': { schema: groupNotFound } },
    },
    409: {
      description: `自选已达上限（${WATCHLIST_MAX} 条）`,
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('watchlist_full') }),
        },
      },
    },
  },
});

const reorderWatchlistRoute = createRoute({
  method: 'put',
  path: '/watchlist/order',
  request: {
    body: {
      content: { 'application/json': { schema: reorderWatchlistRequest } },
    },
  },
  responses: {
    200: {
      description: '已按给定顺序保存，返回变更后的整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    409: {
      description:
        '提交的集合与库里现有的不同（别的设备刚加星 / 取消星），未写入；带最新清单',
      content: { 'application/json': { schema: watchlistChangedResponse } },
    },
  },
});

// —— Watchlist groups (#2276) ——

const groupNameReserved = z.object({
  error: z.literal('watchlist_group_name_reserved'),
});
const groupNameInvalid = z.object({
  error: z.literal('watchlist_group_name_invalid'),
});
const groupIdParam = z.object({ id: z.uuid() });

const createWatchlistGroupRoute = createRoute({
  method: 'post',
  path: '/watchlist/groups',
  request: {
    body: {
      content: { 'application/json': { schema: createWatchlistGroupRequest } },
    },
  },
  responses: {
    200: {
      description: '已新建（排在最前；带 symbol 时它已在新组里），返回整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    409: {
      description: `重名（不分大小写、忽略首尾空格）、分组已达上限（${WATCHLIST_GROUPS_MAX} 个）或自选已满`,
      content: {
        'application/json': {
          schema: z.object({
            error: z.enum([
              'watchlist_group_name_taken',
              'watchlist_groups_full',
              'watchlist_full',
            ]),
          }),
        },
      },
    },
    422: {
      description: '名称是保留名（未分组 / Ungrouped）或不合规',
      content: {
        'application/json': {
          schema: z.union([groupNameReserved, groupNameInvalid]),
        },
      },
    },
  },
});

const renameWatchlistGroupRoute = createRoute({
  method: 'patch',
  path: '/watchlist/groups/{id}',
  request: {
    params: groupIdParam,
    body: {
      content: { 'application/json': { schema: renameWatchlistGroupRequest } },
    },
  },
  responses: {
    200: {
      description: '已改名，返回整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    404: {
      description: '分组不存在',
      content: { 'application/json': { schema: groupNotFound } },
    },
    409: {
      description: '和别的分组重名',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('watchlist_group_name_taken') }),
        },
      },
    },
    422: {
      description: '名称是保留名或不合规',
      content: {
        'application/json': {
          schema: z.union([groupNameReserved, groupNameInvalid]),
        },
      },
    },
  },
});

const deleteWatchlistGroupRoute = createRoute({
  method: 'delete',
  path: '/watchlist/groups/{id}',
  request: { params: groupIdParam },
  responses: {
    200: {
      description: '已删除（幂等）；组里的自选回到「未分组」，返回整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
  },
});

const reorderWatchlistGroupsRoute = createRoute({
  method: 'put',
  path: '/watchlist/groups/order',
  request: {
    body: {
      content: {
        'application/json': { schema: reorderWatchlistGroupsRequest },
      },
    },
  },
  responses: {
    200: {
      description: '已按给定顺序保存，返回整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    409: {
      description:
        '提交的分组集合与库里不同（别的设备刚增删分组），未写入；带最新清单',
      content: { 'application/json': { schema: watchlistChangedResponse } },
    },
  },
});

const moveWatchlistItemRoute = createRoute({
  method: 'put',
  path: '/watchlist/move',
  request: {
    body: {
      content: { 'application/json': { schema: moveWatchlistItemRequest } },
    },
  },
  responses: {
    200: {
      description: '已移到该分组（null = 未分组）的指定位置，返回整份清单',
      content: { 'application/json': { schema: perpWatchlist } },
    },
    404: {
      description: '目标分组不存在',
      content: { 'application/json': { schema: groupNotFound } },
    },
    409: {
      description: '这个标的已不在自选里（别的设备刚取消），未写入；带最新清单',
      content: { 'application/json': { schema: watchlistChangedResponse } },
    },
  },
});

const getChartStatesRoute = createRoute({
  method: 'get',
  path: '/chart-states',
  request: {
    query: z.object({
      /** Comma-separated keys (schemas' parseChartStateKeys) */
      keys: z.string().max(4096),
    }),
  },
  responses: {
    200: {
      description: '这些键里存过的那几个（没存过的不在结果里）',
      content: { 'application/json': { schema: chartStates } },
    },
    400: {
      description: '键为空、太多或形状不认识',
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('invalid_keys') }),
        },
      },
    },
  },
});

const setChartStateRoute = createRoute({
  method: 'put',
  path: '/chart-states',
  request: {
    body: {
      content: { 'application/json': { schema: setChartStateRequest } },
    },
  },
  responses: {
    200: {
      description: '已覆盖 / 已删除（幂等）',
      content: { 'application/json': { schema: setChartStateResponse } },
    },
    409: {
      description: `已存的键达到上限（${CHART_STATES_MAX} 个）`,
      content: {
        'application/json': {
          schema: z.object({ error: z.literal('chart_states_full') }),
        },
      },
    },
  },
});

const router = new OpenAPIHono<AuthEnv>();
router.use('*', requireAuth);
router.use('*', rateLimit({ windowMs: 60_000, max: 120, methods: ['GET'] }));
// A separate tier for writes: changing language is a single click on the
// settings page; a normal user won't exceed single digits a day
router.use(
  '/language',
  rateLimit({ windowMs: 60_000, max: 20, methods: ['PUT'] }),
);
// Starring is a single click in the dropdown, more frequent than changing
// language (starring several coins in a row is normal), but still human speed
router.use(
  '/watchlist',
  rateLimit({ windowMs: 60_000, max: 60, methods: ['PUT'] }),
);
// Reordering is its own path and tier (#1854), not folded into the star
// toggle's: one drag = one PUT, so a burst of drags must not eat the quota
// for starring, and vice versa. Slower than starring because each request is
// a whole-list write under row locks
router.use(
  '/watchlist/order',
  rateLimit({ windowMs: 60_000, max: 30, methods: ['PUT'] }),
);
// Group edits and moves (#2276): human-speed clicks and drags, like the
// order; each path its own bucket (see the note on /watchlist/order)
router.use(
  '/watchlist/groups',
  rateLimit({ windowMs: 60_000, max: 30, methods: ['POST'] }),
);
router.use(
  '/watchlist/groups/order',
  rateLimit({ windowMs: 60_000, max: 30, methods: ['PUT'] }),
);
router.use(
  '/watchlist/groups/:id',
  rateLimit({ windowMs: 60_000, max: 30, methods: ['PATCH', 'DELETE'] }),
);
router.use(
  '/watchlist/move',
  rateLimit({ windowMs: 60_000, max: 60, methods: ['PUT'] }),
);
// Drawings call back only after Vela's own 500ms debounce, and web debounces
// per key again; even drawing and dragging continuously for minutes won't
// reach once per second. Switching contracts also writes away the old
// contract's state, so leave ample headroom
router.use(
  '/chart-states',
  rateLimit({ windowMs: 60_000, max: 90, methods: ['PUT'] }),
);
// Size is checked before parsing: the refine in the schema can only judge
// after parsing the whole body into memory, and Bun accepts 128MB by
// default. Cap = per-value cap + headroom for keys and envelope
const chartStateBodyLimit = bodyLimit({
  maxSize: CHART_STATE_MAX_BYTES + 4096,
  onError: (c) => c.json({ error: 'payload_too_large' as const }, 413),
});
router.use('/chart-states', (c, next) =>
  c.req.method === 'PUT' ? chartStateBodyLimit(c, next) : next(),
);

export const preferencesRoutes = router
  .openapi(getRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    // The column is free text; historical/dirty values shouldn't turn the
    // whole response into a 500: unrecognized means treated as unset, and
    // the frontend will record the current choice
    const parsed = userLang.safeParse(user.lang);
    return c.json({ lang: parsed.success ? parsed.data : null }, 200);
  })
  .openapi(setLanguageRoute, async (c) => {
    const { lang } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    await db.update(users).set({ lang }).where(eq(users.id, user.id));
    return c.json({ lang }, 200);
  })
  .openapi(getWatchlistRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    return c.json(await readWatchlist(user.id), 200);
  })
  .openapi(setWatchlistItemRoute, async (c) => {
    const { symbol, starred, groupId } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await setWatchlistItem(user.id, symbol, starred, groupId ?? null);
    if (!r.ok) {
      if (r.error === 'watchlist_group_not_found')
        return c.json({ error: r.error }, 404);
      return c.json({ error: r.error }, 409);
    }
    // Return the whole list rather than just this item: the frontend replaces
    // its cache directly, saving a GET, and it also brings back "the one the
    // other device just added"
    return c.json(await readWatchlist(user.id), 200);
  })
  .openapi(reorderWatchlistRoute, async (c) => {
    const { symbols } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await reorderWatchlist(user.id, symbols);
    const list = await readWatchlist(user.id);
    if (!r.ok) return c.json({ error: r.error, ...list }, 409);
    return c.json(list, 200);
  })
  .openapi(createWatchlistGroupRoute, async (c) => {
    const { name, symbol } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await createWatchlistGroup(user.id, name, symbol);
    if (!r.ok) {
      if (
        r.error === 'watchlist_group_name_reserved' ||
        r.error === 'watchlist_group_name_invalid'
      )
        return c.json({ error: r.error }, 422);
      return c.json({ error: r.error }, 409);
    }
    return c.json(await readWatchlist(user.id), 200);
  })
  .openapi(renameWatchlistGroupRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { name } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await renameWatchlistGroup(user.id, id, name);
    if (!r.ok) {
      if (r.error === 'watchlist_group_not_found')
        return c.json({ error: r.error }, 404);
      if (r.error === 'watchlist_group_name_taken')
        return c.json({ error: r.error }, 409);
      return c.json({ error: r.error }, 422);
    }
    return c.json(await readWatchlist(user.id), 200);
  })
  .openapi(deleteWatchlistGroupRoute, async (c) => {
    const { id } = c.req.valid('param');
    const user = await ensureUser(c.get('privyDid'));
    await deleteWatchlistGroup(user.id, id);
    return c.json(await readWatchlist(user.id), 200);
  })
  .openapi(reorderWatchlistGroupsRoute, async (c) => {
    const { ids } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await reorderWatchlistGroups(user.id, ids);
    const list = await readWatchlist(user.id);
    if (!r.ok) return c.json({ error: r.error, ...list }, 409);
    return c.json(list, 200);
  })
  .openapi(moveWatchlistItemRoute, async (c) => {
    const { symbol, groupId, before } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await moveWatchlistItem(user.id, symbol, groupId, before);
    if (!r.ok && r.error === 'watchlist_group_not_found')
      return c.json({ error: r.error }, 404);
    const list = await readWatchlist(user.id);
    if (!r.ok)
      return c.json({ error: 'watchlist_changed' as const, ...list }, 409);
    return c.json(list, 200);
  })
  .openapi(getChartStatesRoute, async (c) => {
    const keys = parseChartStateKeys(c.req.valid('query').keys);
    if (!keys) return c.json({ error: 'invalid_keys' as const }, 400);
    const user = await ensureUser(c.get('privyDid'));
    return c.json({ states: await readChartStates(user.id, keys) }, 200);
  })
  .openapi(setChartStateRoute, async (c) => {
    const { key, value } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const r = await writeChartState(user.id, key, value);
    if (!r.ok) return c.json({ error: r.error }, 409);
    return c.json({ key, updatedAt: r.updatedAt }, 200);
  });

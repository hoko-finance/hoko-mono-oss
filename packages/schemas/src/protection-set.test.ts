import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  perpProtectionAction,
  perpProtectionBreakevenBlocker,
  perpProtectionCarrier,
  perpProtectionExistingOrigin,
  perpProtectionPlatformSeen,
  perpProtectionReceiptItem,
  perpProtectionRemoval,
  perpProtectionSetConflict,
  perpProtectionSetReceipt,
} from './perp-protection-set';
import {
  protectionAction,
  protectionBreakevenBlocker,
  protectionCarrier,
  protectionPlatformOrigin,
  protectionPlatformSeen,
  protectionReceiptItem,
  protectionSetConflict,
  protectionSetReceiptOf,
} from './protection-set';

/**
 * #1492 moved the carrier-neutral protection-set schemas out of the perp
 * file so the option editor can share them. The perp endpoint's wire format
 * and the web's types must not move with them: the perp names stay the same
 * schema objects, and the two built by factories produce the same JSON
 * Schema they did before the move (pinned below — a change here is a wire
 * change for `PUT /perps/positions/protection`, not a refactor).
 */
describe('perp protection-set names alias the shared schemas', () => {
  test('same schema objects', () => {
    expect(perpProtectionCarrier).toBe(protectionCarrier);
    expect(perpProtectionPlatformSeen).toBe(protectionPlatformSeen);
    expect(perpProtectionAction).toBe(protectionAction);
    expect(perpProtectionReceiptItem).toBe(protectionReceiptItem);
    expect(perpProtectionSetConflict).toBe(protectionSetConflict);
    expect(perpProtectionBreakevenBlocker).toBe(protectionBreakevenBlocker);
    expect(perpProtectionExistingOrigin.options).toContain(
      protectionPlatformOrigin,
    );
  });

  test('factory-built receipt matches the pre-move JSON Schema', () => {
    const uuid = z.toJSONSchema(z.uuid()) as { pattern?: string };
    expect(z.toJSONSchema(perpProtectionSetReceipt) as unknown).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        targetCarrier: { type: 'string', enum: ['plan', 'platform'] },
        groupId: { type: 'string', format: 'uuid', pattern: uuid.pattern },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string' },
              action: {
                type: 'string',
                enum: ['kept', 'placed', 'amended', 'migrated', 'canceled'],
              },
              ok: { type: 'boolean' },
              error: { type: 'string' },
              ackUnknown: { type: 'boolean' },
              carrier: {
                type: 'string',
                enum: ['exchange', 'plan', 'platform'],
              },
              id: { type: 'string' },
            },
            required: ['ref', 'action', 'ok'],
            additionalProperties: false,
          },
        },
      },
      required: ['ok', 'targetCarrier', 'items'],
      additionalProperties: false,
    });
  });

  test('factory-built removal keeps its strict perp shape', () => {
    const removal = {
      ref: 'r1',
      side: 'sl',
      origin: {
        type: 'existing',
        carrier: 'platform',
        conditionalId: '22222222-2222-4222-8222-222222222222',
        seen: { revision: 3 },
      },
    };
    expect(perpProtectionRemoval.safeParse(removal).success).toBe(true);
    // strictObject survived the move: an extra key is still rejected
    expect(
      perpProtectionRemoval.safeParse({ ...removal, extra: 1 }).success,
    ).toBe(false);
  });

  test('a platform-only receipt narrows only targetCarrier', () => {
    const platformOnly = protectionSetReceiptOf(z.enum(['platform']));
    expect(
      platformOnly.safeParse({ ok: true, targetCarrier: 'plan', items: [] })
        .success,
    ).toBe(false);
    expect(
      platformOnly.safeParse({ ok: true, targetCarrier: 'platform', items: [] })
        .success,
    ).toBe(true);
  });
});

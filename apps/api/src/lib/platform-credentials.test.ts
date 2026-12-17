import { describe, expect, test } from 'bun:test';
import {
  liveEnvCredentialExchanges,
  type PlatformEnvCredential,
  platformEnvCredentials,
} from './platform-credentials';

const cred = (exchange: 'okx' | 'bitget', simulated: boolean) =>
  ({
    credentials: {
      exchange,
      apiKey: 'k',
      apiSecret: 's',
      passphrase: 'p',
      simulated,
    },
    simulated,
  }) as PlatformEnvCredential;

/**
 * #219: the startup warning for "live credentials + dev fallback" shares one
 * table with dev hosting. The warning used to check OKX / Deribit separately
 * by variable name; adding hosting for Bitget without updating it would have
 * lost a guardrail.
 */
describe('liveEnvCredentialExchanges', () => {
  test('picks only exchanges with hosted live credentials; demo and unconfigured do not alert', () => {
    expect(
      liveEnvCredentialExchanges({
        okx: cred('okx', true),
        deribit: null,
        bitget: null,
      }),
    ).toEqual([]);
    expect(
      liveEnvCredentialExchanges({
        okx: cred('okx', false),
        deribit: null,
        bitget: null,
      }),
    ).toEqual(['okx']);
  });

  test('once Bitget is added to the hosted table, the alert covers it automatically (no second place to change)', () => {
    expect(
      liveEnvCredentialExchanges({
        okx: null,
        deribit: null,
        bitget: cred('bitget', false),
      }),
    ).toEqual(['bitget']);
  });
});

describe('platformEnvCredentials', () => {
  test('the table covers every tradable exchange; Bitget is currently explicitly not hosted', () => {
    const table = platformEnvCredentials();
    expect(Object.keys(table).sort()).toEqual(['bitget', 'deribit', 'okx']);
    expect(table.bitget).toBeNull();
  });
});

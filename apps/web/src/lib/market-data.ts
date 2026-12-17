import type {
  MarketDataProvider,
  MarketDataRouting,
  MarketDataSettings,
  PutMarketDataCredentials,
} from '@hoko/schemas';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type MessageKey, t } from '@/i18n';
import { api, queryInit } from './api';

/**
 * The user's own market-data source keys and per-class source choice over
 * `/market-data` (#2284, backend #2282): the settings page's 「行情数据源」.
 * Keys go up once and never come back — the server answers with each
 * source's state and the key's last 4 characters.
 */

export const MARKET_DATA_SETTINGS_KEY = ['market-data-settings'] as const;

const md = () => api['market-data'];

export function useMarketDataSettings(enabled = true) {
  return useQuery({
    queryKey: MARKET_DATA_SETTINGS_KEY,
    enabled,
    queryFn: async ({ signal }) => {
      const res = await md().settings.$get(undefined, queryInit(signal));
      if (res.status !== 200) throw new Error(`market-data ${res.status}`);
      return (await res.json()) as MarketDataSettings;
    },
  });
}

/** Why a save was refused, as the dialog shows it */
const SAVE_ERROR: Record<number, MessageKey> = {
  422: 'market-data-key-invalid',
  502: 'market-data-key-unreachable',
  429: 'market-data-key-rate-limited',
};

/**
 * `PUT /market-data/credentials`: the server checks the key with the vendor
 * before storing it. Never retried — a resend is the user's call. Throws the
 * message to show; the dialog keeps the fields so a typo can be fixed
 */
export function useSaveMarketDataKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['market_data_key_save'],
    retry: 0,
    mutationFn: async (input: PutMarketDataCredentials) => {
      const res = await md().credentials.$put({ json: input });
      if (res.status === 200) return (await res.json()) as MarketDataSettings;
      throw new Error(
        t(SAVE_ERROR[res.status as number] ?? 'market-data-key-save-failed'),
      );
    },
    onSuccess: (settings) => {
      qc.setQueryData(MARKET_DATA_SETTINGS_KEY, settings);
    },
  });
}

export function useDeleteMarketDataKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['market_data_key_delete'],
    retry: 0,
    mutationFn: async (provider: MarketDataProvider) => {
      const res = await md().credentials[':provider'].$delete({
        param: { provider },
      });
      if (res.status !== 200)
        throw new Error(t('market-data-key-delete-failed'));
      return (await res.json()) as MarketDataSettings;
    },
    onSuccess: (settings) => {
      qc.setQueryData(MARKET_DATA_SETTINGS_KEY, settings);
    },
  });
}

/** `PUT /market-data/routing`: the whole per-class choice at once */
export function useSetMarketDataRouting() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['market_data_routing'],
    retry: 0,
    mutationFn: async (routing: MarketDataRouting) => {
      const res = await md().routing.$put({ json: routing });
      if (res.status !== 200) throw new Error(t('market-data-routing-failed'));
      return (await res.json()) as MarketDataSettings;
    },
    onSuccess: (settings) => {
      qc.setQueryData(MARKET_DATA_SETTINGS_KEY, settings);
    },
  });
}

/**
 * `PUT /market-data/yahoo` (#2318): Yahoo Finance as a source, on or off.
 * Never retried, like the other settings writes
 */
export function useSetMarketDataYahoo() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['market_data_yahoo'],
    retry: 0,
    mutationFn: async (enabled: boolean) => {
      const res = await md().yahoo.$put({ json: { enabled } });
      if (res.status !== 200) throw new Error(t('market-data-yahoo-failed'));
      return (await res.json()) as MarketDataSettings;
    },
    onSuccess: (settings) => {
      qc.setQueryData(MARKET_DATA_SETTINGS_KEY, settings);
    },
  });
}

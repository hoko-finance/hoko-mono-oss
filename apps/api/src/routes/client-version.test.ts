import { describe, expect, test } from 'bun:test';
import { type ClientVersions, clientVersions } from '@hoko/schemas';
import { OpenAPIHono } from '@hono/zod-openapi';
import {
  buildClientVersions,
  createClientVersionRoutes,
  normalizeDownloadUrl,
} from './client-version';

const EMPTY = {
  CLIENT_MIN_VERSION_IOS: '',
  CLIENT_MIN_VERSION_ANDROID: '',
  CLIENT_MIN_VERSION_DESKTOP: '',
  CLIENT_LATEST_VERSION_IOS: '',
  CLIENT_LATEST_VERSION_ANDROID: '',
  CLIENT_LATEST_VERSION_DESKTOP: '',
  CLIENT_DOWNLOAD_URL_IOS: '',
  CLIENT_DOWNLOAD_URL_ANDROID: '',
  CLIENT_DOWNLOAD_URL_DESKTOP: '',
};

async function fetchPolicy(e: typeof EMPTY): Promise<ClientVersions> {
  // Mounted the way app.ts does
  const app = new OpenAPIHono().route(
    '/platform',
    createClientVersionRoutes(e),
  );
  const res = await app.request('/platform/client-version');
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const body = await res.json();
  // The response honors the shared schema the web reads it with
  return clientVersions.parse(body);
}

const NONE = { min: null, latest: null, url: null };

describe('GET /platform/client-version', () => {
  test('nothing configured → every platform unrestricted', async () => {
    expect(await fetchPolicy(EMPTY)).toEqual({
      ios: NONE,
      android: NONE,
      desktop: NONE,
    });
  });

  test('per-platform values, normalized', async () => {
    const body = await fetchPolicy({
      ...EMPTY,
      CLIENT_MIN_VERSION_IOS: '1.2',
      CLIENT_LATEST_VERSION_IOS: 'v1.4.0',
      CLIENT_DOWNLOAD_URL_IOS: 'https://apps.apple.com/app/id123',
      CLIENT_MIN_VERSION_DESKTOP: '2.0.0',
      CLIENT_DOWNLOAD_URL_DESKTOP: ' https://downloads.example.com/ ',
    });
    expect(body.ios).toEqual({
      min: '1.2.0',
      latest: '1.4.0',
      url: 'https://apps.apple.com/app/id123',
    });
    expect(body.android).toEqual(NONE);
    expect(body.desktop).toEqual({
      min: '2.0.0',
      latest: null,
      url: 'https://downloads.example.com/',
    });
  });

  test('malformed values are served as unset, not as-is', async () => {
    const body = await fetchPolicy({
      ...EMPTY,
      CLIENT_MIN_VERSION_ANDROID: '1.2.x',
      CLIENT_LATEST_VERSION_ANDROID: 'latest',
      CLIENT_DOWNLOAD_URL_ANDROID: 'javascript:alert(1)',
    });
    expect(body.android).toEqual(NONE);
  });

  test('POST is not routed', async () => {
    const app = new OpenAPIHono().route(
      '/platform',
      createClientVersionRoutes(EMPTY),
    );
    const res = await app.request('/platform/client-version', {
      method: 'POST',
    });
    expect(res.status).toBe(404);
  });
});

test('normalizeDownloadUrl only keeps http(s)', () => {
  expect(normalizeDownloadUrl('')).toBeNull();
  expect(normalizeDownloadUrl('not a url')).toBeNull();
  expect(normalizeDownloadUrl('itms-apps://x')).toBeNull();
  expect(normalizeDownloadUrl('http://a.test/x')).toBe('http://a.test/x');
});

test('buildClientVersions covers all three platforms', () => {
  expect(Object.keys(buildClientVersions(EMPTY)).sort()).toEqual([
    'android',
    'desktop',
    'ios',
  ]);
});

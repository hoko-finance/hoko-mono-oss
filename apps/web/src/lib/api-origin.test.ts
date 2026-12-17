import { describe, expect, test } from 'bun:test';
import {
  apiBaseUrl,
  apiUrl,
  apiWebSocketUrl,
  publicWebOrigin,
  remoteApiOrigin,
} from './api-origin';
import { LIVE_ORIGIN } from './paper-mode';

const PAGE = {
  protocol: 'https:',
  host: 'app.example.com',
  origin: 'https://app.example.com',
};
const NATIVE_PAGE = {
  protocol: 'capacitor:',
  host: 'localhost',
  origin: 'capacitor://localhost',
};

describe('remoteApiOrigin', () => {
  test('a browser and the desktop app stay same-origin, whatever the env says', () => {
    for (const platform of ['web', 'electron'] as const) {
      expect(remoteApiOrigin(platform, undefined)).toBeNull();
      expect(remoteApiOrigin(platform, 'https://api.example.com')).toBeNull();
    }
  });

  test('a native build uses the configured origin, path and slash dropped', () => {
    expect(remoteApiOrigin('ios', 'https://app.example.com/')).toBe(
      'https://app.example.com',
    );
    expect(remoteApiOrigin('android', 'http://127.0.0.1:3410/x')).toBe(
      'http://127.0.0.1:3410',
    );
  });

  test('a native build without a usable value falls back to the live terminal', () => {
    for (const v of [undefined, '', '  ', 'not a url', 'ftp://x.example']) {
      expect(remoteApiOrigin('ios', v)).toBe(LIVE_ORIGIN);
    }
  });
});

describe('URLs', () => {
  test('a browser keeps the relative /api and its own host for the socket', () => {
    expect(apiBaseUrl(null)).toBe('/api');
    expect(apiUrl('/notifications/preferences', null)).toBe(
      '/api/notifications/preferences',
    );
    expect(apiWebSocketUrl(PAGE, null)).toBe('wss://app.example.com/api/ws');
    expect(
      apiWebSocketUrl({ protocol: 'http:', host: 'localhost:5173' }, null),
    ).toBe('ws://localhost:5173/api/ws');
    expect(publicWebOrigin(PAGE, null)).toBe('https://app.example.com');
  });

  test('a native build points every URL at the remote origin, never at capacitor://', () => {
    const origin = 'https://app.example.com';
    expect(apiBaseUrl(origin)).toBe('https://app.example.com/api');
    expect(apiUrl('/time', origin)).toBe('https://app.example.com/api/time');
    expect(apiWebSocketUrl(NATIVE_PAGE, origin)).toBe(
      'wss://app.example.com/api/ws',
    );
    expect(apiWebSocketUrl(NATIVE_PAGE, 'http://127.0.0.1:3410')).toBe(
      'ws://127.0.0.1:3410/api/ws',
    );
    expect(publicWebOrigin(NATIVE_PAGE, origin)).toBe(origin);
  });
});

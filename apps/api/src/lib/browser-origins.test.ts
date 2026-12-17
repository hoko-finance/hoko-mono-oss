import { describe, expect, test } from 'bun:test';
import { allowedBrowserOrigins, NATIVE_APP_ORIGINS } from './browser-origins';

describe('allowedBrowserOrigins', () => {
  test('CORS_ORIGINS, trimmed, plus the iOS app shell', () => {
    expect(
      allowedBrowserOrigins(
        ' https://app.example.com , http://localhost:5173,,',
      ),
    ).toEqual([
      'https://app.example.com',
      'http://localhost:5173',
      'capacitor://localhost',
    ]);
  });

  test('the native shells stay allowed when CORS_ORIGINS is set to something else, or empty', () => {
    for (const v of ['https://app.example.com', '']) {
      for (const o of NATIVE_APP_ORIGINS) {
        expect(allowedBrowserOrigins(v)).toContain(o);
      }
    }
  });

  test('no duplicates when CORS_ORIGINS already names it', () => {
    expect(allowedBrowserOrigins('capacitor://localhost')).toEqual([
      'capacitor://localhost',
    ]);
  });

  test('only the exact Capacitor origin, nothing looser', () => {
    expect(NATIVE_APP_ORIGINS).toEqual(['capacitor://localhost']);
  });
});

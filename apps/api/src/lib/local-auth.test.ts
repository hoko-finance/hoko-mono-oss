import { describe, expect, test } from 'bun:test';
import { isLoopbackAddress, localRequestRejection } from './local-auth';

/**
 * Header names are always looked up lowercase (Hono's c.req.header is
 * case-insensitive; this follows the same convention)
 */
const req =
  (headers: Record<string, string>) =>
  (name: string): string | undefined =>
    Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];

describe('local-mode request-level gate (#895)', () => {
  test.each([
    [
      'Vite dev 代理（changeOrigin 后 Host 是上游）',
      {
        host: 'localhost:3001',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-origin',
      },
    ],
    ['直连 127.0.0.1', { host: '127.0.0.1:3001' }],
    ['IPv6 环回', { host: '[::1]:3001', origin: 'http://[::1]:5173' }],
    [
      '本机代理转发了环回地址',
      {
        host: '127.0.0.1:3001',
        'x-forwarded-for': '127.0.0.1, ::1',
        'x-real-ip': '::ffff:127.0.0.1',
        forwarded: 'for="[::1]:51234";proto=http',
      },
    ],
    [
      'localhost 两个端口之间算同站',
      {
        host: 'localhost:3001',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-site',
      },
    ],
  ])('allowed: %s', (_name, headers) => {
    expect(localRequestRejection(req(headers))).toBeNull();
  });

  test.each([
    ['DNS rebinding（Host 是攻击者域名）', { host: 'evil.example:3001' }],
    ['缺 Host', {}],
    [
      '别的网站发来的 CSRF',
      {
        host: '127.0.0.1:3001',
        origin: 'https://evil.example',
      },
    ],
    [
      '长得像环回的域名',
      {
        host: '127.0.0.1:3001',
        origin: 'http://127.0.0.1.nip.io',
      },
    ],
    [
      'Origin: null（沙箱 iframe / file://）',
      {
        host: '127.0.0.1:3001',
        origin: 'null',
      },
    ],
    [
      '跨站导航（无 Origin 的 GET）',
      {
        host: '127.0.0.1:3001',
        'sec-fetch-site': 'cross-site',
      },
    ],
    [
      'cloudflared / Caddy 转发公网 IP',
      {
        host: '127.0.0.1:3001',
        'x-forwarded-for': '203.0.113.9',
      },
    ],
    [
      'XFF 里混了一跳外部地址',
      {
        host: '127.0.0.1:3001',
        'x-forwarded-for': '127.0.0.1, 198.51.100.4',
      },
    ],
    ['nginx 的 X-Real-IP', { host: '127.0.0.1:3001', 'x-real-ip': '10.0.0.8' }],
    [
      'Cloudflare 的 CF-Connecting-IP',
      {
        host: '127.0.0.1:3001',
        'cf-connecting-ip': '2001:db8::1',
      },
    ],
    [
      'RFC 7239 Forwarded',
      {
        host: '127.0.0.1:3001',
        forwarded: 'for=192.0.2.60;proto=https',
      },
    ],
    [
      'Forwarded 里认不出地址（混淆写法）',
      {
        host: '127.0.0.1:3001',
        forwarded: 'for=_hidden',
      },
    ],
  ])('rejected: %s', (_name, headers) => {
    expect(localRequestRejection(req(headers))).toBeString();
  });

  test('loopback address detection', () => {
    for (const a of [
      '127.0.0.1',
      '127.8.9.10',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
    ]) {
      expect(isLoopbackAddress(a)).toBe(true);
    }
    for (const a of [
      '0.0.0.0',
      '10.0.0.1',
      '::',
      '128.0.0.1',
      'localhost',
      '',
    ]) {
      expect(isLoopbackAddress(a)).toBe(false);
    }
  });
});

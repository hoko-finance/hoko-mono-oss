import { describe, expect, test } from 'bun:test';
import { buildPublicUrls } from './public-urls';

describe('public MCP / OAuth URLs (#2187)', () => {
  test('dedicated MCP host: protocol on mcp.hoko.finance, consent on the app', () => {
    const u = buildPublicUrls({
      web: 'https://app.hoko.finance',
      mcp: 'https://mcp.hoko.finance',
    });
    expect(u.mcpResource).toBe('https://mcp.hoko.finance/mcp');
    expect(u.issuer).toBe('https://mcp.hoko.finance');
    expect(u.protectedResourceMetadata).toBe(
      'https://mcp.hoko.finance/.well-known/oauth-protected-resource/mcp',
    );
    expect(u.oauthEndpoint('authorize')).toBe(
      'https://mcp.hoko.finance/oauth/authorize',
    );
    expect(u.oauthEndpoint('token')).toBe(
      'https://mcp.hoko.finance/oauth/token',
    );
    // The Privy session lives on the web origin, so the consent page does too
    expect(u.consent('abc')).toBe(
      'https://app.hoko.finance/oauth/consent?req=abc',
    );
  });

  test('same-host layout (no PUBLIC_MCP_ORIGIN): everything under /api', () => {
    const u = buildPublicUrls({ web: 'https://paper.example.com', mcp: '' });
    expect(u.mcpResource).toBe('https://paper.example.com/api/mcp');
    expect(u.issuer).toBe('https://paper.example.com');
    expect(u.protectedResourceMetadata).toBe(
      'https://paper.example.com/.well-known/oauth-protected-resource/api/mcp',
    );
    expect(u.oauthEndpoint('register')).toBe(
      'https://paper.example.com/api/oauth/register',
    );
    expect(u.consent('a b')).toBe(
      'https://paper.example.com/oauth/consent?req=a%20b',
    );
  });

  test('the PRM path form is the resource path behind the well-known prefix (RFC 9728 §3.1)', () => {
    for (const mcp of ['', 'https://mcp.hoko.finance']) {
      const u = buildPublicUrls({ web: 'https://app.hoko.finance', mcp });
      const resource = new URL(u.mcpResource);
      const prm = new URL(u.protectedResourceMetadata);
      expect(prm.origin).toBe(resource.origin);
      expect(prm.pathname).toBe(
        `/.well-known/oauth-protected-resource${resource.pathname}`,
      );
      // The issuer is the resource's origin, with no path (RFC 8414 discovery)
      expect(u.issuer).toBe(resource.origin);
    }
  });
});

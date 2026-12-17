import { describe, expect, test } from 'bun:test';
import { statusBarLinks } from './statusbar-links';

const legal = {
  terms: 'https://hoko.finance/legal/terms?lang=en',
  privacy: 'https://hoko.finance/legal/privacy?lang=en',
  disclaimer: 'https://hoko.finance/legal/disclaimer?lang=en',
};

describe('status bar small links (#1857)', () => {
  test('hosted: status · terms · privacy · risk disclosure · contact, in that order', () => {
    const links = statusBarLinks(
      {
        statusPage: 'https://status.hoko.finance/',
        supportEmail: 'support@hoko.finance',
      },
      legal,
    );
    expect(links.map((l) => [l.key, l.href, l.external])).toEqual([
      ['status', 'https://status.hoko.finance/', true],
      ['terms', legal.terms, true],
      ['privacy', legal.privacy, true],
      ['disclaimer', legal.disclaimer, true],
      ['contact', 'mailto:support@hoko.finance', false],
    ]);
  });

  test('open-source edition: only the legal links, no Hoko status page or mailbox', () => {
    expect(statusBarLinks(null, legal).map((l) => l.key)).toEqual([
      'terms',
      'privacy',
      'disclaimer',
    ]);
  });
});

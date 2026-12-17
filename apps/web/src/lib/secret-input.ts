/**
 * An input holding a secret that is not a login password (an exchange API
 * secret, a market-data key). `type="password"` makes the browser and every
 * password manager read the form as a login: they offer to save or fill a
 * password, and the iCloud Passwords extension pops "Enable Password
 * AutoFill" over the page each time the field takes focus (seen 2026-12-15
 * on the market-data key dialog, whose key id + secret pair looks exactly
 * like username + password).
 *
 * So the field stays `type="text"`, is masked visually with `SECRET_MASK`,
 * and carries each manager's own ignore marker (1Password, LastPass,
 * Bitwarden, Dashlane's `data-form-type`). Spread these on every field of
 * such a form, the non-secret ones too: a manager judges the form, not one
 * field. Cost against a real password field: the masked text can be copied
 * — fine for a value the user is pasting in from the vendor's page
 */
export const SECRET_INPUT_ATTRS = {
  type: 'text',
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const;

/** Dots instead of the characters, as a password field shows them */
export const SECRET_MASK = '[-webkit-text-security:disc]';

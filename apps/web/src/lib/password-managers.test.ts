import { expect, test } from 'bun:test';
import { setupDom } from '../test/dom';
import { ignorePasswordManagers } from './password-managers';

setupDom();

const MARKERS = {
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
};
const markers = (field: Element | null) =>
  Object.fromEntries(
    Object.keys(MARKERS).map((k) => [k, field?.getAttribute(k)]),
  );
const observed = () => new Promise((r) => setTimeout(r, 0));

test('every field carries the opt-outs: there already, added later, nested or not', async () => {
  document.body.innerHTML = '<label>Price <input id="there"></label>';
  const stop = ignorePasswordManagers();
  // 1Password reads this one for the whole page
  expect(document.body.getAttribute('data-1p-ignore')).toBe('true');
  expect(markers(document.querySelector('#there'))).toEqual(MARKERS);

  const dialog = document.createElement('div');
  dialog.innerHTML = '<form><p><input id="group"></p><textarea></textarea>';
  document.body.append(dialog);
  const own = document.createElement('input');
  own.setAttribute('data-form-type', 'date');
  dialog.append(own);
  await observed();
  expect(markers(document.querySelector('#group'))).toEqual(MARKERS);
  expect(markers(document.querySelector('textarea'))).toEqual(MARKERS);
  // What a field says about itself stays
  expect(own.getAttribute('data-form-type')).toBe('date');

  // Signed out: the login page's fields are theirs to fill
  stop();
  expect(document.body.hasAttribute('data-1p-ignore')).toBe(false);
  const email = document.createElement('input');
  document.body.append(email);
  await observed();
  expect(markers(email)['data-1p-ignore']).toBeNull();
});

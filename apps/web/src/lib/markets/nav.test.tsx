import { afterEach, expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setupDom } from '../../test/dom';
import { useSoloMarkets } from './nav';

setupDom();
afterEach(() => Reflect.deleteProperty(window, 'hokoDesktop'));

function solo(address: string): boolean {
  let result = false;
  function Probe() {
    result = useSoloMarkets();
    return null;
  }
  render(
    <MemoryRouter initialEntries={[address]}>
      <Probe />
    </MemoryRouter>,
  );
  return result;
}

test('a window opened for a layout has no top navigation, on that page only', () => {
  expect(solo('/markets?solo=1&layout=default')).toBe(true);
  expect(solo('/markets?layout=aaaaaaaa')).toBe(false);
  expect(solo('/markets')).toBe(false);
  // Gone on to trade from there: the way back has to be there
  expect(solo('/perps?solo=1')).toBe(false);
});

test('desktop app: told by the window, whose address the shell builds', () => {
  window.hokoDesktop = { platform: 'electron', windowRole: 'popout' };
  expect(solo('/markets?layout=aaaaaaaa')).toBe(true);
  expect(solo('/perps')).toBe(false);
  window.hokoDesktop = { platform: 'electron', windowRole: 'main' };
  expect(solo('/markets?layout=aaaaaaaa')).toBe(false);
});

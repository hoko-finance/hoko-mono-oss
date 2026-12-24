import { afterEach, beforeEach, expect, test } from 'bun:test';
import { fireEvent, render } from '@testing-library/react';
import { useEffect } from 'react';
import { t } from '@/i18n';
import { readActivityHeight } from '@/lib/chart-view-state';
import { COVERED_ATTR, DOCK_GAP_BOTTOM } from '@/lib/vela/activity-dock';
import { setupDom } from '../test/dom';
import { PerpActivityFloat } from './perp-activity-float';

setupDom();

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

function boxed(r: {
  left: number;
  top: number;
  width: number;
  height: number;
}) {
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({ ...r, right: r.left + r.width, bottom: r.top + r.height }) as DOMRect;
  return el;
}

test('floats without remounting the list; the grip resizes and remembers', () => {
  const stage = boxed({ left: 69, top: 117, width: 1346, height: 710 });
  const frame = boxed({ left: 0, top: 0, width: 1440, height: 835 });
  let mounts = 0;
  function List() {
    useEffect(() => {
      mounts += 1;
    }, []);
    return <p>rows</p>;
  }
  const ui = (over: HTMLElement | null) => (
    <PerpActivityFloat stage={over} frame={frame} className='in-flow'>
      <List />
    </PerpActivityFloat>
  );
  const view = render(ui(null));
  const root = view.container.firstElementChild as HTMLElement;
  expect(root.className).toBe('in-flow');
  expect(view.queryByRole('separator')).toBeNull();

  view.rerender(ui(stage));
  expect(root.className).toContain('absolute');
  // Lowers the splitters, which would take the grip's pointer
  expect(stage.hasAttribute(COVERED_ATTR)).toBe(true);
  expect(root.style.height).toBe('298px');
  const grip = view.getByRole('separator', {
    name: t('perp-chart-resize-activity'),
  });
  fireEvent.keyDown(grip, { key: 'ArrowUp' });
  expect(root.style.height).toBe('314px');
  // Still anchored above the chart's time axis
  expect(root.style.top).toBe(`${117 + 710 - DOCK_GAP_BOTTOM - 314}px`);
  expect(readActivityHeight()).toBe(314);

  view.rerender(ui(null));
  expect(root.className).toBe('in-flow');
  expect(root.style.height).toBe('');
  expect(stage.hasAttribute(COVERED_ATTR)).toBe(false);
  view.rerender(ui(stage));
  expect(root.style.height).toBe('314px');
  expect(mounts).toBe(1);
});

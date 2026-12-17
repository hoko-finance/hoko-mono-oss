import { describe, expect, test } from 'bun:test';
import {
  dockFits,
  dockMaxWidth,
  fitDockWidth,
  PLAYBOOK_DOCK_CHART_MIN,
  PLAYBOOK_DOCK_GAP,
  PLAYBOOK_DOCK_MAX,
  PLAYBOOK_DOCK_MIN,
} from './playbook-dock-width';

/** The narrowest area that holds the column and a usable chart */
const FLOOR = PLAYBOOK_DOCK_MIN + PLAYBOOK_DOCK_GAP + PLAYBOOK_DOCK_CHART_MIN;

describe('docked playbook width (#2084)', () => {
  test('docks only where the chart keeps its minimum beside the column', () => {
    expect(dockFits(FLOOR)).toBe(true);
    expect(dockFits(FLOOR - 1)).toBe(false);
    // the perps page at 1280 with the order panel and book beside the chart
    expect(dockFits(612)).toBe(false);
  });

  test('the column may take what the chart can spare, up to its own maximum', () => {
    expect(dockMaxWidth(FLOOR)).toBe(PLAYBOOK_DOCK_MIN);
    expect(dockMaxWidth(FLOOR + 100)).toBe(PLAYBOOK_DOCK_MIN + 100);
    expect(dockMaxWidth(4000)).toBe(PLAYBOOK_DOCK_MAX);
  });

  test('a stored width is drawn inside the bounds of this area, not rewritten', () => {
    expect(fitDockWidth(500, 2000)).toBe(500);
    expect(fitDockWidth(100, 2000)).toBe(PLAYBOOK_DOCK_MIN);
    expect(fitDockWidth(5000, 2000)).toBe(PLAYBOOK_DOCK_MAX);
    // a narrower window squeezes it so the chart keeps its minimum
    expect(fitDockWidth(600, FLOOR + 50)).toBe(PLAYBOOK_DOCK_MIN + 50);
  });
});

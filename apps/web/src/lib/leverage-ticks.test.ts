import { describe, expect, test } from 'bun:test';
import { hiddenOnSmallScreen, leverageTicks } from './leverage-ticks';

const narrowHidden = (max: number) =>
  leverageTicks(max).filter((v) => hiddenOnSmallScreen(max, v));

describe('leverageTicks', () => {
  test('caps up to 20x', () => {
    expect(leverageTicks(20)).toEqual([1, 2, 5, 8, 10, 15, 20]);
    expect(leverageTicks(10)).toEqual([1, 2, 5, 8, 10]);
    expect(leverageTicks(3)).toEqual([1, 2, 3]);
    expect(leverageTicks(1)).toEqual([1]);
  });

  test('caps up to 50x', () => {
    expect(leverageTicks(50)).toEqual([1, 5, 10, 15, 20, 30, 50]);
    expect(leverageTicks(25)).toEqual([1, 5, 10, 15, 20, 25]);
  });

  test('caps up to 100x', () => {
    expect(leverageTicks(100)).toEqual([1, 5, 10, 20, 50, 75, 100]);
    expect(leverageTicks(75)).toEqual([1, 5, 10, 20, 50, 75]);
    expect(leverageTicks(60)).toEqual([1, 5, 10, 20, 50, 60]);
  });

  test('above 100x: every 25x after 100x up to the cap', () => {
    expect(leverageTicks(125)).toEqual([1, 10, 20, 50, 75, 100, 125]);
    expect(leverageTicks(150)).toEqual([1, 10, 20, 50, 75, 100, 125, 150]);
    expect(leverageTicks(200)).toEqual([
      1, 10, 20, 50, 75, 100, 125, 150, 175, 200,
    ]);
    // a cap off the 25x grid is still labelled last
    expect(leverageTicks(140)).toEqual([1, 10, 20, 50, 75, 100, 125, 140]);
  });
});

describe('hiddenOnSmallScreen', () => {
  test('the up-to-100x tier drops 5x', () => {
    expect(narrowHidden(100)).toEqual([5]);
    expect(narrowHidden(75)).toEqual([5]);
  });

  test('above 150x drops 10x; 150x and below keep it', () => {
    expect(narrowHidden(200)).toEqual([10]);
    expect(narrowHidden(175)).toEqual([10]);
    expect(narrowHidden(150)).toEqual([]);
    expect(narrowHidden(125)).toEqual([]);
  });

  test('lower tiers hide nothing, and the cap is never hidden', () => {
    expect(narrowHidden(50)).toEqual([]);
    expect(narrowHidden(20)).toEqual([]);
    expect(hiddenOnSmallScreen(5, 5)).toBe(false);
    expect(hiddenOnSmallScreen(10, 10)).toBe(false);
  });
});

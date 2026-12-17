import { describe, expect, test } from 'bun:test';
import { createSnapFeedback } from './snap-feedback';

describe('snap feedback (#2340)', () => {
  test('taps on entering a target, not while hovering it', () => {
    let taps = 0;
    const f = createSnapFeedback(() => {
      taps += 1;
    });
    f.at(undefined);
    f.at('tp:a');
    f.at('tp:a');
    f.at('tp:a');
    expect(taps).toBe(1);
  });

  test('leaving and coming back, or moving to another tier, taps again', () => {
    let taps = 0;
    const f = createSnapFeedback(() => {
      taps += 1;
    });
    f.at('tp:a');
    f.at(undefined);
    f.at('tp:a');
    f.at('tp:b');
    expect(taps).toBe(3);
  });

  test('a new drag starts fresh', () => {
    let taps = 0;
    const f = createSnapFeedback(() => {
      taps += 1;
    });
    f.at('tp:a');
    f.reset();
    f.at('tp:a');
    expect(taps).toBe(2);
  });
});

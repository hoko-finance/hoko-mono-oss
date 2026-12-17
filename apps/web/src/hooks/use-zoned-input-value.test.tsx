import { afterEach, describe, expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { parseInputValue, setDisplayTimeZone } from '@/lib/display-time';
import { updateDisplayTimeZone } from '@/stores/display-prefs';
import { setupDom } from '../test/dom';
import { useZonedInputValue } from './use-zoned-input-value';

setupDom();

afterEach(() => {
  updateDisplayTimeZone('browser');
  setDisplayTimeZone(undefined);
});

describe('useZonedInputValue (review of release #1884)', () => {
  test('a zone switch rewrites the wall time, keeping the instant', () => {
    updateDisplayTimeZone('exchange');
    const { result } = renderHook(() => useZonedInputValue());
    act(() => result.current[1]('2026-12-01T22:00'));
    const instant = parseInputValue(result.current[0]);
    expect(instant).toBe(Date.parse('2026-12-01T14:00:00Z'));

    act(() => updateDisplayTimeZone('America/New_York'));
    // 14:00Z is 09:00 in New York (UTC-5 in December)
    expect(result.current[0]).toBe('2026-12-01T09:00');
    expect(parseInputValue(result.current[0])).toBe(instant);
  });

  test('crossing a date and DST: still the same instant', () => {
    updateDisplayTimeZone('Asia/Tokyo');
    const { result } = renderHook(() => useZonedInputValue());
    act(() => result.current[1]('2026-07-01T03:30'));
    const instant = parseInputValue(result.current[0]);

    act(() => updateDisplayTimeZone('America/Los_Angeles'));
    // 2026-06-30T18:30Z → 11:30 the previous day in LA (UTC-7, summer)
    expect(result.current[0]).toBe('2026-06-30T11:30');
    expect(parseInputValue(result.current[0])).toBe(instant);
  });

  test('empty stays empty', () => {
    const { result } = renderHook(() => useZonedInputValue());
    act(() => updateDisplayTimeZone('UTC'));
    expect(result.current[0]).toBe('');
  });
});

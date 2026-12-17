import { describe, expect, test } from 'bun:test';
import { anySignal, queryInit } from './api';

describe('anySignal without AbortSignal.any (WebKit before iOS 17.4)', () => {
  test('aborts when any input aborts, with that input’s reason', () => {
    const a = new AbortController();
    const b = new AbortController();
    const s = anySignal([a.signal, b.signal], undefined);
    expect(s.aborted).toBe(false);
    const reason = new DOMException('late', 'TimeoutError');
    b.abort(reason);
    expect(s.aborted).toBe(true);
    expect(s.reason).toBe(reason);
    a.abort(new Error('second'));
    expect(s.reason).toBe(reason);
  });

  test('an input already aborted gives an aborted signal', () => {
    const a = new AbortController();
    a.abort('gone');
    const s = anySignal([new AbortController().signal, a.signal], undefined);
    expect(s.aborted).toBe(true);
    expect(s.reason).toBe('gone');
  });

  test('uses the native one when there is one', () => {
    const native = new AbortController().signal;
    expect(anySignal([], () => native)).toBe(native);
  });
});

describe('queryInit', () => {
  test('follows the caller’s signal', () => {
    const c = new AbortController();
    const { init } = queryInit(c.signal);
    c.abort();
    expect(init.signal.aborted).toBe(true);
  });
});

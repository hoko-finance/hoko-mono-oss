import { useEffect, useState } from 'react';

/**
 * Debounce: updates only after the value stops changing for delayMs (so
 * typing doesn't fire a request per keystroke)
 */
export function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

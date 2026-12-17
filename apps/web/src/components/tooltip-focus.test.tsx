import { afterEach, describe, expect, test } from 'bun:test';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@hoko/ui';
import { act, fireEvent, render } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { setupDom } from '../test/dom';

setupDom();

/**
 * Shared Tooltip (packages/ui): a focus opens it only when it is keyboard
 * focus (`:focus-visible`). A dialog auto-focusing its first ? used to pop
 * that row's help on every open (perp chart / trade settings, 2026-11-06).
 * happy-dom doesn't track focus-visible, so the selector is stubbed.
 */
// Captured on first stub: the DOM only exists once setupDom's beforeAll ran
let realMatches: Element['matches'] | null = null;
function stubFocusVisible(value: boolean) {
  if (!realMatches) realMatches = Element.prototype.matches;
  const real = realMatches;
  Element.prototype.matches = function (this: Element, sel: string) {
    if (sel === ':focus-visible') return value;
    return real.call(this, sel);
  } as Element['matches'];
}
afterEach(() => {
  if (realMatches) Element.prototype.matches = realMatches;
});

function renderTip() {
  const view = render(
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type='button'>?</button>
        </TooltipTrigger>
        <TooltipContent>help text</TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  );
  const trigger = view.getByRole('button');
  // Radix mirrors the open state on the trigger: closed / delayed-open /
  // instant-open
  const open = () => trigger.getAttribute('data-state') !== 'closed';
  return { trigger, open };
}

describe('Tooltip opening on focus', () => {
  test('focus moved by script (dialog auto-focus) leaves it closed', () => {
    stubFocusVisible(false);
    const { trigger, open } = renderTip();
    act(() => {
      trigger.focus();
    });
    expect(open()).toBe(false);
  });

  test('keyboard focus still opens it', () => {
    stubFocusVisible(true);
    const { trigger, open } = renderTip();
    act(() => {
      trigger.focus();
    });
    expect(open()).toBe(true);
  });
});

describe('Tooltip closing on a press', () => {
  /**
   * Radix Select / DropdownMenu triggers prevent their pointerdown (to keep
   * focus), and Radix's tooltip skips its "a press closes me" then: a hint
   * around the Markets page's exchange picker stayed over the list it had
   * opened (#2273)
   */
  function renderPreventing() {
    const view = render(
      <Tooltip defaultOpen>
        <TooltipTrigger asChild>
          <span>
            <button type='button' onPointerDown={(e) => e.preventDefault()}>
              pick
            </button>
          </span>
        </TooltipTrigger>
        <TooltipContent>hint</TooltipContent>
      </Tooltip>,
    );
    const span = view.getByRole('button').parentElement as HTMLElement;
    return {
      button: view.getByRole('button'),
      span,
      open: () => span.getAttribute('data-state') !== 'closed',
    };
  }

  test('a mouse press closes it even when the child prevented it', () => {
    const { button, open } = renderPreventing();
    expect(open()).toBe(true);
    act(() => {
      fireEvent.pointerDown(button, { pointerType: 'mouse' });
    });
    expect(open()).toBe(false);
  });

  test('and keeps it closed until the pointer leaves', () => {
    stubFocusVisible(true);
    const { button, span, open } = renderPreventing();
    act(() => {
      fireEvent.pointerDown(button, { pointerType: 'mouse' });
    });
    // Radix would reopen on this focus (its own press flag never got set)
    act(() => {
      span.focus();
    });
    expect(open()).toBe(false);
    act(() => {
      fireEvent.pointerLeave(span, { pointerType: 'mouse' });
    });
    act(() => {
      span.blur();
      span.focus();
    });
    expect(open()).toBe(true);
  });
});

describe('Tooltip and portaled descendants', () => {
  /**
   * A Radix Select / DropdownMenu list renders in a portal but stays a React
   * descendant of the trigger, so its pointer events bubble up to the
   * tooltip trigger through the React tree. On the Markets page the hint
   * around the exchange picker popped up over the list as soon as the mouse
   * moved onto an option (2026-12-15, #2277): opening the list turns off
   * pointer events outside it, the browser reports a pointerleave on the
   * trigger (clearing the "pressed" guard), and the option's pointermove then
   * reached Radix's "hover opens" handler
   */
  function renderWithPortal() {
    const view = render(
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild>
          <span>
            <button type='button'>pick</button>
            {createPortal(
              <div role='option' aria-selected='false' tabIndex={-1}>
                OKX
              </div>,
              document.body,
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent>hint</TooltipContent>
      </Tooltip>,
    );
    const button = view.getByRole('button');
    const span = button.parentElement as HTMLElement;
    return {
      button,
      span,
      option: view.getByRole('option'),
      open: () => span.getAttribute('data-state') !== 'closed',
    };
  }

  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

  test('a pointer moving over the portaled list does not open it', async () => {
    const { button, span, option, open } = renderWithPortal();
    act(() => {
      fireEvent.pointerDown(button, { pointerType: 'mouse' });
      fireEvent.pointerLeave(span, { pointerType: 'mouse' });
    });
    act(() => {
      fireEvent.pointerMove(option, { pointerType: 'mouse' });
    });
    await settle();
    expect(open()).toBe(false);
  });

  test('a touch tap on the portaled list does not toggle it', async () => {
    const { option, open } = renderWithPortal();
    act(() => {
      fireEvent.pointerDown(option, { pointerType: 'touch' });
      fireEvent.click(option);
    });
    await settle();
    expect(open()).toBe(false);
  });

  test('keyboard focus moving through the portaled list does not open it', () => {
    stubFocusVisible(true);
    const { option, open } = renderWithPortal();
    act(() => {
      option.focus();
    });
    expect(open()).toBe(false);
  });

  test('hovering the trigger itself still opens it', async () => {
    const { button, open } = renderWithPortal();
    act(() => {
      fireEvent.pointerMove(button, { pointerType: 'mouse' });
    });
    await settle();
    expect(open()).toBe(true);
  });
});

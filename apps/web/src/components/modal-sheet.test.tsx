import { describe, expect, mock, test } from 'bun:test';
import { fireEvent, render } from '@testing-library/react';
import { chartSheetPlacement } from '../lib/landscape';
import { setupDom } from '../test/dom';
import { ModalSheet, ModalSheetHost } from './modal-sheet';

setupDom();

const noop = () => {};

describe('ModalSheet body scroll lock', () => {
  test('a confirm opened inside an open sheet, then both closing together, leaves the page scrollable', () => {
    // The TP/SL editor is open, then its "Changes to make" confirm opens
    // inside it (a later commit, so it remembered the editor's `hidden`); the
    // request succeeds and both unmount in one commit, outer cleanup first
    const sheets = (confirm: boolean) => (
      <ModalSheet onClose={noop}>
        {confirm ? <ModalSheet onClose={noop}>confirm</ModalSheet> : null}
      </ModalSheet>
    );
    const view = render(sheets(false));
    view.rerender(sheets(true));
    expect(document.body.style.overflow).toBe('hidden');
    view.unmount();
    expect(document.body.style.overflow).toBe('');
  });

  test('closing in either order: locked until the last one closes', () => {
    const outer = render(<ModalSheet onClose={noop}>a</ModalSheet>);
    const inner = render(<ModalSheet onClose={noop}>b</ModalSheet>);
    outer.unmount();
    expect(document.body.style.overflow).toBe('hidden');
    inner.unmount();
    expect(document.body.style.overflow).toBe('');
  });

  test('puts back what the page had before the first sheet', () => {
    document.body.style.overflow = 'clip';
    try {
      const a = render(<ModalSheet onClose={noop}>a</ModalSheet>);
      const b = render(<ModalSheet onClose={noop}>b</ModalSheet>);
      b.unmount();
      a.unmount();
      expect(document.body.style.overflow).toBe('clip');
    } finally {
      document.body.style.overflow = '';
    }
  });
});

/**
 * Fake landscape (2026-10-30): the chart page's ⊕ / pick-confirm sheets go
 * into the rotated panel, or they'd show up sideways
 */
describe('ModalSheetHost', () => {
  test('a host given: the sheet portals into it, capped to the host', () => {
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const view = render(
        <ModalSheetHost.Provider value={host}>
          <ModalSheet onClose={noop}>in host</ModalSheet>
        </ModalSheetHost.Provider>,
      );
      expect(host.textContent).toBe('in host');
      const panel = host.querySelector('.bg-card');
      expect(panel?.classList.contains('max-h-[88%]')).toBe(true);
      expect(panel?.classList.contains('max-h-[88svh]')).toBe(false);
      view.unmount();
    } finally {
      host.remove();
    }
  });

  test('no host: body, as before', () => {
    const view = render(<ModalSheet onClose={noop}>in body</ModalSheet>);
    expect(view.baseElement).toBe(document.body);
    expect(document.body.textContent).toContain('in body');
    view.unmount();
  });
});

/**
 * The full-page chart turning in and out of fake landscape must not animate:
 * Vela measures its plot once, right after the switch, and a panel still
 * turning gives it a sideways box (see chartSheetPlacement)
 */
describe('the full-page chart panel', () => {
  for (const fake of [true, false])
    test(`no CSS transition, slide-in kept (fake landscape: ${fake})`, () => {
      const view = render(
        <ModalSheet bare onClose={noop} className={chartSheetPlacement(fake)}>
          chart
        </ModalSheet>,
      );
      const panel = document.body.querySelector('.bg-card');
      const classes = [...(panel?.classList ?? [])];
      expect(classes.filter((c) => c.startsWith('transition'))).toEqual([
        'transition-none',
      ]);
      expect(classes).toContain('animate-in');
      expect(classes.some((c) => c.includes('rotate(-90deg)'))).toBe(fake);
      view.unmount();
    });
});

describe('dismissible (tap-label menus, 2026-11-13)', () => {
  const backdropOf = () => {
    const el = document.body.querySelector(
      '.fixed.inset-0 > .absolute.inset-0',
    );
    if (!el) throw new Error('no backdrop');
    return el;
  };
  const esc = () =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }),
    );

  test('a press that starts and ends on the backdrop closes it', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible>
        menu
      </ModalSheet>,
    );
    const backdrop = backdropOf();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  test('a click with no press on the backdrop (the click synthesized after the tap that opened it) does not close it', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible>
        menu
      </ModalSheet>,
    );
    fireEvent.click(backdropOf());
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
  });

  test('a press inside the panel does not close it', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible>
        <span>inside</span>
      </ModalSheet>,
    );
    const inside = view.getByText('inside');
    fireEvent.pointerDown(inside);
    fireEvent.click(inside);
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
  });

  test('Esc closes it and is consumed (the page leaves the expanded chart alone)', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible>
        menu
      </ModalSheet>,
    );
    const ev = new KeyboardEvent('keydown', {
      key: 'Escape',
      cancelable: true,
    });
    window.dispatchEvent(ev);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
    view.unmount();
  });

  test('an open Radix layer (Select list, AlertDialog) takes Esc and the outside press first', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible>
        settings
      </ModalSheet>,
    );
    for (const [name, value] of [
      ['data-radix-popper-content-wrapper', ''],
      ['role', 'alertdialog'],
    ] as const) {
      const layer = document.createElement('div');
      layer.setAttribute(name, value);
      document.body.append(layer);
      const ev = new KeyboardEvent('keydown', {
        key: 'Escape',
        cancelable: true,
      });
      window.dispatchEvent(ev);
      // Left for Radix to close its own layer
      expect(ev.defaultPrevented).toBe(false);
      const backdrop = backdropOf();
      fireEvent.pointerDown(backdrop);
      fireEvent.click(backdrop);
      layer.remove();
    }
    expect(onClose).not.toHaveBeenCalled();
    // Layer gone: back to closing on Esc
    esc();
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  test('not dismissible (the default, forms): backdrop and Esc do nothing', () => {
    const onClose = mock(() => {});
    const view = render(<ModalSheet onClose={onClose}>form</ModalSheet>);
    const backdrop = backdropOf();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    esc();
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
  });

  test('Esc only reaches the top sheet: a form opened over a menu keeps both', () => {
    const menuClose = mock(() => {});
    const formClose = mock(() => {});
    const menu = render(
      <ModalSheet onClose={menuClose} dismissible>
        menu
      </ModalSheet>,
    );
    const form = render(<ModalSheet onClose={formClose}>form</ModalSheet>);
    esc();
    expect(menuClose).not.toHaveBeenCalled();
    expect(formClose).not.toHaveBeenCalled();
    form.unmount();
    esc();
    expect(menuClose).toHaveBeenCalledTimes(1);
    menu.unmount();
  });

  test('not closable (request in flight): neither closes it', () => {
    const onClose = mock(() => {});
    const view = render(
      <ModalSheet onClose={onClose} dismissible closable={false}>
        busy
      </ModalSheet>,
    );
    const backdrop = backdropOf();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    esc();
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
  });
});

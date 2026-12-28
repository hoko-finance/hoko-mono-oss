import { useEffect, useRef } from 'react';

/**
 * The 「行情」 page's document title: the active window's contract with its 24h
 * turnover, price change and open interest, then the layout's name
 * (`BTCUSDT.P $82.9亿 +1.25% 持仓 $45亿 · 默认布局 · 行情`). The quote is first because
 * a browser tab shows only the first few words; the name stays, to tell
 * several windows apart in the Dock and the window menu.
 *
 * Kept outside React: the page owns the name and a chart window the quote,
 * and a quote handed up as state would re-render the whole page each tick
 */
let name: string | undefined;
let quote: { by: object; text: string } | undefined;

function write() {
  if (name === undefined) return;
  const next = quote ? `${quote.text} · ${name}` : name;
  if (document.title !== next) document.title = next;
}

/** The page's part, while it shows; the title before comes back after */
export function useMarketsTitle(title: string) {
  useEffect(() => {
    const before = document.title;
    return () => {
      name = undefined;
      document.title = before;
    };
  }, []);
  useEffect(() => {
    name = title;
    write();
  }, [title]);
}

/**
 * A chart window's part; undefined = it isn't the active one. A window only
 * takes back its own quote, so the order in which the one left and the one
 * picked update doesn't matter
 */
export function useMarketsTitleQuote(text: string | undefined) {
  const me = useRef({}).current;
  useEffect(() => {
    if (text !== undefined) quote = { by: me, text };
    else if (quote?.by === me) quote = undefined;
    write();
  }, [text, me]);
  useEffect(
    () => () => {
      if (quote?.by !== me) return;
      quote = undefined;
      write();
    },
    [me],
  );
}

/*! Hoko — compiled output; the source is not public. Elastic License 2.0, see LICENSE at the repository root. Built on Vela (@luxalgo/vela, Apache-2.0): see apps/web/public/licenses/vela/. */
const c="hoko-statusline-stats",r="data-hoko-sl-stats";export const STATS_ROW=".hoko-sl-stats";const p=18,h=`
${STATS_ROW} {
  position: absolute;
  inset-inline-start: calc(var(--vela-toolbar-gutter, 0px) + 10px);
  max-width: calc(100% - var(--vela-toolbar-gutter, 0px) - var(--vela-scale-gutter, 0px) - 24px);
  box-sizing: border-box;
  height: ${p}px;
  margin-inline-start: -7px;
  padding: 0 7px;
  z-index: 9;
  display: flex;
  align-items: center;
  gap: 10px;
  overflow: hidden;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  border-radius: 4px;
  background: color-mix(in srgb, var(--vela-bg, transparent) 60%, transparent);
}
${STATS_ROW}[hidden] { display: none; }
${STATS_ROW} > * { flex: none; }
[${r}] [data-vela-pane-at-top] { translate: 0 ${p}px; }
`;export function mountStatuslineStats(u){const n=u?.statusline?.el,s=n?.parentElement;if(!n||!s)return null;const a=s.ownerDocument;if(!a.getElementById(c)){const t=a.createElement("style");t.id=c;t.textContent=h;a.head.append(t)}const e=a.createElement("div");e.className=STATS_ROW.slice(1);e.dataset.velaScreenshot="1";e.hidden=!0;n.after(e);const d=()=>{e.style.top=`${n.offsetTop+n.offsetHeight}px`},i=()=>{if(e.hidden)return;const t=[...e.children];for(const o of t)o.style.display="";for(let o=t.length-1;o>0;o--){if(e.scrollWidth<=e.clientWidth)break;t[o].style.display="none"}};d();const l=typeof ResizeObserver>"u"?null:new ResizeObserver(()=>{d();i()});l?.observe(n);l?.observe(s);return{el:e,setShown(t){if(e.hidden!==t)return;e.hidden=!t;s.toggleAttribute(r,t);if(t)i()},trim:i,dispose(){l?.disconnect();s.removeAttribute(r);e.remove()}}}
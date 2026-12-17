/*! Hoko — compiled output; the source is not public. Elastic License 2.0, see LICENSE at the repository root. Built on Vela (@luxalgo/vela, Apache-2.0): see apps/web/public/licenses/vela/. */
import{BRAND as d}from"@/lib/product-brand";const f="hoko-vela-watermark",i="hoko-watermark",m="hoko-watermark-brand",w="hoko-watermark-symbol",l="hoko-watermark-demo";export const SYMBOL_WATERMARK_ATTR="data-symbol-watermark";const A="data-long",b=6;export const DEMO_WATERMARK_ATTR="data-demo-watermark",WATERMARK_BRAND=d.shortName,REPLAY_WATERMARK_SETTING="watermark.replay";const y="vela-watermark-replay",S=`
.vela-watermark.${i} { opacity: 1; }
.vela-watermark.${i} > :not(.${m}) { opacity: 0.05; }
.vela-watermark > .${m} {
  opacity: 0.12;
  font-size: max(12px, 0.6em);
  font-weight: 700;
  letter-spacing: 0.12em;
  margin-top: 0.3em;
}
.vela-watermark.${i} > .${y} {
  opacity: 0.18;
  font-size: max(14px, 0.9em);
  margin-top: 0.15em;
}
.vela-watermark.${i} > .${l} {
  display: none;
  opacity: 0.14;
  color: var(--warning);
  font-size: max(28px, 2em);
  font-weight: 700;
  letter-spacing: 0.08em;
  line-height: 1.1;
  margin-bottom: 0.1em;
}
[${DEMO_WATERMARK_ATTR}='on'] .vela-watermark.${i} > .${l} {
  display: block;
}
.vela-watermark.${i} > .${l}[${A}] {
  font-size: max(20px, 1.3em);
}
[${SYMBOL_WATERMARK_ATTR}='off'] .vela-watermark > .${w} {
  visibility: hidden;
  height: 0;
}
[${SYMBOL_WATERMARK_ATTR}='off'] .vela-watermark > .${m} {
  margin-top: 0;
}
`;function v(t){if(t.getElementById(f))return;const e=t.createElement("style");e.id=f;e.textContent=S;t.head.appendChild(e)}export function watermarkText(t,e){if(e&&t.startsWith(`${e} · `))return t;const n=/^([A-Z0-9]+)-([A-Z0-9]+)-PERP( · .*)?$/.exec(t),r=n?`${n[1]}${n[2]}${n[3]??""}`:t;return e?`${e} · ${r}`:r}export function mountWatermarkBrand(t,e,n,r,c){const o=t.querySelector(".vela-watermark"),s=o?.firstElementChild;if(!o||!s)return!1;v(t.ownerDocument);o.classList.add(i);s.classList.add(w);const k=()=>{const a=s.textContent??"",p=watermarkText(a,n),u=c?c(p):p;if(u===a)return;s.textContent=u;e?.()};k();new MutationObserver(k).observe(s,{childList:!0,characterData:!0,subtree:!0});if(!o.querySelector(`.${m}`)){const a=t.ownerDocument.createElement("span");a.className=m;a.textContent=WATERMARK_BRAND;o.appendChild(a)}if(r&&!o.querySelector(`.${l}`)){const a=t.ownerDocument.createElement("span");a.className=l;a.textContent=r;if(r.length>b)a.setAttribute(A,"");o.insertBefore(a,s)}return!0}export function chartMarkLine(t,e=d,n=!0){return e.chartMark?{text:e.chartMark,on:n}:{text:"shell-demo",on:t}}export function setDemoWatermark(t,e){if(e)t.setAttribute(DEMO_WATERMARK_ATTR,"on");else t.removeAttribute(DEMO_WATERMARK_ATTR)}export function setSymbolWatermark(t,e){if(e)t.removeAttribute(SYMBOL_WATERMARK_ATTR);else t.setAttribute(SYMBOL_WATERMARK_ATTR,"off")}export function bindSymbolWatermark(t,e,n){t.setWatermarkVisible=(r)=>n(r);return(r)=>{setSymbolWatermark(e,r);t.watermarkOn=r}}
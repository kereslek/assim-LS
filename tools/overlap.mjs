// Text that collides, or is cut off by the box around it: an in-page check shared by tools/site-test.mjs (made-up
// fixtures) and tools/live-audit.mjs (the deployed page, real data). Run it with page.evaluate(TEXT_OVERLAP, opts).
//
// For every visible text node it takes the rendered line boxes (Range.getClientRects; an SVG <text> gives its own box),
// and for every visible control (a button, a link, a tab, a field) the boxes it paints: its own when it has a background
// or a border, else those of the parts inside it that do (a History pill inside its 44 px tap box), else its text or
// icon. It trims all of them to what their scroll and clip boxes still show, and reports
//   overlap  two texts (or an icon-only control's glyph) from unrelated elements drawn on top of each other
//   cover    v0.8.4: a text and a control (or two controls) from unrelated elements drawn on top of each other: a button's
//            pill over a line of text, a field over a label, one button over another (v0.8.3 compared text with text
//            only, so a History pill drawn over the "30D net" line of a Discovery card passed, its own label clear)
//   clip     text or a control cut by a box that hides overflow (v0.8.4: a box that scrolls up and down but also cuts
//            its content at the side counts: only a strip that scrolls sideways alone may hide what is beyond its edge;
//            an ellipsis is fine: that is intended)
//   edge     v0.8.4: text or a control past the screen's left or right edge (the page itself never scrolls sideways)
//   zoom     v0.8.4: on a touch screen or a phone width, a field under 16 px: iOS Safari zooms into it when it is tapped
//            and keeps that zoom, and the page then shows cut off at the right (the Compare picker's search, 14 px)
// Each check is per layer: the page, the detail panel, a pop-up note, the search list, a sticky header copy, the bar on
// top, the workspace, ... are layers of their own (one layer covering another is intended), and an element that sticks
// (position: sticky) covers what scrolls under it on purpose.
// Line boxes carry the font's leading, so each is trimmed by 16% top and bottom before the test, a control's box by 1 px,
// and a collision needs more than a pixel both ways.
// Deliberate cases: an element (or one inside it) marked data-ovl="ok" is left out of the cover and overlap tests: use it
// only where the overlap is intended, and say why next to it (none needed in v0.8.4).
// opts.root: a selector to check under (default the body). opts.safe: report sections and element kinds (tag and first
// class) only, never text: the live audit runs on real data. opts.only: a list of kinds to report (default all).
export const TEXT_OVERLAP = (opts = {}) => {
  const out = [], root = (opts.root && document.querySelector(opts.root)) || document.body;
  const LAYERS = '#pop, #ctip, #q-list, .sh, #sheet, .pz-hint, #totop, header.top, .mc-nav, #fullv, #bbar, #bmore, #hx, #hxtip, #hxring, #gemwhy, #ws-tabs, #ws, .ebsheet, #gwel, #gsheet'; // v0.8.7: a guest's welcome card and the guest sheet are layers over the page (the audit read the page under them as overlaps) // v0.8.0: the phone's bottom bar, its sheet, the explanation card; the gem's why; v0.8.4: the workspace, the error sheet
  const CTL = 'button, a[href], [role="button"], [role="tab"], [role="switch"], input:not([type="hidden"]), select, textarea, summary';
  const FIELD = 'input:not([type="hidden"]), select, textarea';
  const vw = document.documentElement.clientWidth;
  const seen = (el) => {
    if (el.closest('[hidden], template, script, style, noscript, option, select, textarea')) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    if (r.width <= 1 && r.height <= 1 && cs.overflow === 'hidden') return false; // read aloud only (a visually hidden label)
    return cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity !== 0;
  };
  const seenCtl = (el) => { // a field is its own box (its text lives in its value, not in the page)
    if (!el.matches(FIELD)) return seen(el);
    if (el.closest('[hidden], template')) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity !== 0;
  };
  const secOf = (el) => {
    const c = el.closest('[data-chartbox]');
    if (c) return 'chart ' + c.dataset.chartbox;
    const s = el.closest('#pop, #q-list, .sh, .sheet-head, #sheet-body, .ws-head, #ws-body, header, #subhead, footer, section[id], aside[id], #banner, #lockscreen, #loaderr, .totop');
    if (!s) return 'page';
    return s.id ? '#' + s.id : s.tagName.toLowerCase() + (typeof s.className === 'string' && s.className ? '.' + s.className.split(' ')[0] : '');
  };
  const cls = (el) => (typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '').split(' ')[0];
  // an element's tag and first class (public page structure); its text only off the live page
  const desc = (el, txt) => (el.id ? '#' + el.id : el.tagName.toLowerCase() + (cls(el) ? '.' + cls(el) : '')) + (txt && !opts.safe ? ' "' + txt.trim().replace(/\s+/g, ' ').slice(0, 24) + '"' : '');
  const alpha = (c) => { if (!c || c === 'transparent') return 0; const m = /rgba?\(([^)]*)\)/.exec(c); if (m) { const p = m[1].split(/[,/\s]+/).filter(Boolean); return p.length > 3 ? parseFloat(p[3]) : 1; } const s = /\/\s*([\d.]+%?)\s*\)$/.exec(c); return s ? (s[1].endsWith('%') ? parseFloat(s[1]) / 100 : parseFloat(s[1])) : 1; };
  const paints = (e) => {
    const cs = getComputedStyle(e);
    if (alpha(cs.backgroundColor) >= 0.04 || cs.backgroundImage !== 'none') return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some((s) => parseFloat(cs['border' + s + 'Width']) >= 0.5 && !/none|hidden/.test(cs['border' + s + 'Style']) && alpha(cs['border' + s + 'Color']) >= 0.04);
  };
  // the boxes that clip a text: any ancestor that hides overflow (html and body never count). A box that scrolls may hide
  // what is scrolled out of it, in the direction it scrolls: up and down always; sideways only when it scrolls sideways
  // alone (a swipe strip, a wide table's box), never a panel that scrolls down and cuts its content at the side
  const clipOf = (start) => {
    const list = [];
    for (let a = start; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const svg = a.tagName.toLowerCase() === 'svg';
      const r = a.getBoundingClientRect(), bl = a.clientLeft || 0, bt = a.clientTop || 0;
      const box = svg ? r : { left: r.left + bl, top: r.top + bt, right: r.left + bl + (a.clientWidth || r.width), bottom: r.top + bt + (a.clientHeight || r.height) };
      const free = a.matches('.sh-in, .qhint'), mpx = a.matches('.mpx'), wide = a.matches('.tbl-box, .heat-box, .hs-tbl'); // a wide table scrolls both ways on purpose (History's day table too)
      const sy = free || (!mpx && /auto|scroll/.test(cs.overflowY));
      const sx = free || (!mpx && /auto|scroll/.test(cs.overflowX) && (wide || a.scrollHeight <= a.clientHeight + 1));
      list.push({ a, box, sx, sy });
      if (cs.position === 'fixed') break;
    }
    return list;
  };
  const stickyOf = (el) => { for (let a = el; a && a !== root && a !== document.body; a = a.parentElement) { const p = getComputedStyle(a).position; if (p === 'sticky') return a; } return null; };
  // trim a box through its clip boxes: null when nothing of it shows; cut = the box that hides part of it (not by scrolling)
  const trim = (r0, clips) => {
    let r = { left: r0.left, top: r0.top, right: r0.right, bottom: r0.bottom }, cut = null;
    for (const c of clips) {
      const nr = { left: Math.max(r.left, c.box.left), top: Math.max(r.top, c.box.top), right: Math.min(r.right, c.box.right), bottom: Math.min(r.bottom, c.box.bottom) };
      if (nr.right - nr.left < 0.5 || nr.bottom - nr.top < 0.5) return { r: null, cut: null };
      const lx = r.right - r.left - (nr.right - nr.left) > 1.5, ly = r.bottom - r.top - (nr.bottom - nr.top) > Math.max(2, (r.bottom - r.top) * 0.25);
      if (!cut && ((lx && !c.sx) || (ly && !c.sy))) cut = c.a;
      r = nr;
    }
    return { r, cut };
  };
  const ok = (el) => !!el.closest('[data-ovl="ok"]');
  const items = [], cache = new Map(), edged = new Set();
  const edge = (r, el, txt) => { if ((r.right > vw + 1 || r.left < -1) && !edged.has(el)) { edged.add(el); out.push({ kind: 'edge', sec: secOf(el), a: desc(el, txt), b: `${Math.round(r.left < -1 ? r.left : r.right - vw)}px` }); } };
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.nodeValue.trim() ? 1 : 2) });
  for (let n; (n = tw.nextNode());) {
    const el = n.parentElement;
    if (!el || !seen(el)) continue;
    const svgT = el.closest('svg') ? el.closest('text') || el : null;
    let rects;
    if (svgT) rects = [svgT.getBoundingClientRect()];
    else { const rg = document.createRange(); rg.selectNodeContents(n); rects = [...rg.getClientRects()]; }
    rects = rects.filter((r) => r.width > 0.5 && r.height > 0.5);
    if (!rects.length) continue;
    const host = svgT || el;
    let clips = cache.get(host);
    if (!clips) { clips = clipOf(svgT ? svgT.parentElement : el); cache.set(host, clips); }
    // a table's sticky first column covers the cells scrolled under it
    const cell = el.closest('td, th'), tb = cell && cell.closest('.tbl-box');
    let stickR = null;
    if (cell && tb && cell.cellIndex > 0 && tb.scrollLeft > 0) { const f = cell.parentElement.cells[0]; if (f && getComputedStyle(f).position === 'sticky') stickR = f.getBoundingClientRect().right; }
    let ell = false;
    for (let a = el; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).textOverflow === 'ellipsis') { ell = true; break; }
    for (const r0 of rects) {
      const rr = { left: r0.left, top: r0.top, right: r0.right, bottom: r0.bottom };
      if (stickR != null) rr.left = Math.max(rr.left, stickR);
      if (rr.right - rr.left < 0.5) continue;
      const { r, cut } = trim(rr, clips);
      if (!r) continue;
      if (cut && !ell) out.push({ kind: 'clip', sec: secOf(el), a: desc(el, n.nodeValue), b: desc(cut) });
      edge(r, el, n.nodeValue);
      if (r.right - r.left < 1) continue;
      items.push({ el: host, txt: n.nodeValue, layer: host.closest(LAYERS), st: stickyOf(host), r });
    }
  }
  // icon-only controls: their glyph counts like text
  for (const b of root.querySelectorAll('button, a[href], [role="button"]')) {
    if (b.textContent.trim() || !seen(b)) continue;
    const g = b.querySelector('svg');
    if (!g) continue;
    const r0 = g.getBoundingClientRect();
    if (r0.width < 1 || r0.height < 1) continue;
    const { r } = trim(r0, clipOf(b.parentElement || b)); // v0.8.4: what its scroll box still shows (a toolbar scrolled under the workspace's tabs)
    if (!r || r.right - r.left < 1 || r.bottom - r.top < 1) continue;
    edge(r, b, b.getAttribute('aria-label') || '');
    items.push({ el: b, txt: '', icon: true, layer: b.closest(LAYERS), st: stickyOf(b), r });
  }
  // v0.8.4: controls, by the boxes they paint (their tap box can be larger and see-through: that part is not drawn)
  const ctls = [];
  for (const c of root.querySelectorAll(CTL)) {
    if (!seenCtl(c) || c.closest('svg')) continue;
    const label = opts.safe ? '' : (c.getAttribute('aria-label') || c.textContent || c.getAttribute('placeholder') || '');
    let boxes = [];
    if (c.matches(FIELD) || paints(c)) boxes = [c.getBoundingClientRect()];
    else for (const d of c.querySelectorAll('*')) {
      if (d.closest('svg') || d.closest(CTL) !== c || !seen(d) || !paints(d)) continue;
      const q = d.getBoundingClientRect();
      if (q.width < 2 || q.height < 2 || boxes.some((b) => q.left >= b.left - 0.5 && q.right <= b.right + 0.5 && q.top >= b.top - 0.5 && q.bottom <= b.bottom + 0.5)) continue;
      boxes.push(q);
      if (boxes.length >= 12) break;
    }
    if (!boxes.length) continue;
    const clips = clipOf(c.parentElement || c);
    for (const b0 of boxes) {
      if (b0.width < 2 || b0.height < 2) continue;
      const { r, cut } = trim(b0, clips);
      if (!r) continue;
      if (cut) out.push({ kind: 'clip', sec: secOf(c), a: desc(c, label), b: desc(cut) });
      edge(r, c, label);
      if (r.right - r.left < 2 || r.bottom - r.top < 2) continue;
      ctls.push({ el: c, txt: label, ctl: true, layer: c.closest(LAYERS), st: stickyOf(c), r });
    }
  }
  // v0.8.4: a field under 16 px on a touch screen or a phone width: iOS Safari zooms into it when it is tapped
  if (matchMedia('(hover:none) and (pointer:coarse)').matches || vw <= 520) {
    for (const f of root.querySelectorAll('input, select, textarea')) {
      if (/^(hidden|checkbox|radio|range|button|submit|reset|color|file|image)$/i.test(f.type || '') || !seenCtl(f)) continue;
      const fs = parseFloat(getComputedStyle(f).fontSize);
      if (fs < 15.95) out.push({ kind: 'zoom', sec: secOf(f), a: desc(f), b: `${fs}px` });
    }
  }
  const ins = (it) => { const r = it.r, h = r.bottom - r.top; if (it.ctl) return { l: r.left + 1, r: r.right - 1, t: r.top + 1, b: r.bottom - 1 }; const k = it.icon ? 0.1 : 0.16; return { l: r.left + 0.5, r: r.right - 0.5, t: r.top + h * k, b: r.bottom - h * k }; };
  const A = [...items, ...ctls].map((it) => ({ ...it, q: ins(it) })).sort((x, y) => x.q.t - y.q.t);
  const pairs = new Set(), ids = new Map(), eid = (e) => { if (!ids.has(e)) ids.set(e, ids.size); return ids.get(e); };
  for (let i = 0; i < A.length; i++) {
    const a = A[i];
    for (let j = i + 1; j < A.length && A[j].q.t < a.q.b; j++) {
      const b = A[j];
      if (a.el === b.el || a.layer !== b.layer || a.st !== b.st) continue;
      if (!a.ctl && !b.ctl) { if (a.el.contains(b.el) || b.el.contains(a.el)) continue; } // two texts: unrelated elements only
      else if ((a.ctl && a.el.contains(b.el)) || (b.ctl && b.el.contains(a.el))) continue; // a control and what it holds
      else if (a.ctl && b.ctl && (a.el.contains(b.el) || b.el.contains(a.el))) continue;
      if (ok(a.el) || ok(b.el)) continue;
      const w = Math.min(a.q.r, b.q.r) - Math.max(a.q.l, b.q.l), h = Math.min(a.q.b, b.q.b) - Math.max(a.q.t, b.q.t);
      if (w <= 1 || h <= 1) continue;
      const k = Math.min(eid(a.el), eid(b.el)) + ':' + Math.max(eid(a.el), eid(b.el));
      if (pairs.has(k)) continue;
      pairs.add(k);
      out.push({ kind: a.ctl || b.ctl ? 'cover' : 'overlap', sec: secOf(a.el), a: desc(a.el, a.txt), b: desc(b.el, b.txt) });
    }
  }
  return opts.only ? out.filter((x) => opts.only.includes(x.kind)) : out;
};

// v0.8.4: A Discovery card's History pill against the card's own lines, card by card (the strip scrolled through): the pill's top
// under every line of text, and nothing of the card's content below its box
export const DISC_FOOT = () => {
  const bad = [];
  let n = 0;
  for (const c of document.querySelectorAll('#disc .dcw')) {
    const b = c.querySelector('.mc.dc'), h = c.querySelector(':scope > .hbtn > span');
    if (!b || !h || !b.getClientRects().length) continue;
    n++;
    let low = b.getBoundingClientRect().top;
    const tw = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    for (let t; (t = tw.nextNode());) {
      if (!t.nodeValue.trim() || !t.parentElement.getClientRects().length || getComputedStyle(t.parentElement).display === 'none') continue;
      const rg = document.createRange(); rg.selectNodeContents(t);
      for (const r of rg.getClientRects()) if (r.height > 0.5) low = Math.max(low, r.bottom - r.height * 0.16);
    }
    const pt = h.getBoundingClientRect().top, over = b.scrollHeight - b.clientHeight;
    if (pt < low - 0.5 || over > 1) bad.push({ pill: Math.round(pt), text: Math.round(low), over });
  }
  return { n, bad };
};

// v0.8.5 (the owner's iPhone, 3 Dec 2026: History read "$$1.8360000000000002e+24B" and "$3e+26B"): numbers no reader should meet.
// Over every visible text node under opts.root (a selector or a list of them; default the body: HTML text, SVG <text> such as
// axis ticks and off-the-scale labels, day cards, tables), it counts the elements whose own text holds
//   exp      an exponent ("1.8e+24", "3e-7")
//   nan, inf, undef, null   "NaN", "Infinity", "undefined", "null"
//   dollar2  a doubled currency sign ("$$1.8B")
//   dec      a number with more than 4 decimals once its leading zeros are dropped ("1.8360000000000002"; 0.0000037 is fine)
//   tick     an axis tick (an SVG <text> or a .yax label) reading more than $1T
// Canvas pixels can't be read. opts.safe (the live audit, real data): kinds and counts only, never a word of the text.
export const BAD_NUMBERS = (opts = {}) => {
  const roots = [].concat(opts.root || 'body').flatMap((s) => [...document.querySelectorAll(s)]);
  const kinds = { exp: 0, nan: 0, inf: 0, undef: 0, null: 0, dollar2: 0, dec: 0, tick: 0 }, ex = [], done = new Set(), vis = new Map();
  const seen = (el) => {
    if (vis.has(el)) return vis.get(el);
    let v = !el.closest('[hidden], template, script, style, noscript, title, desc');
    if (v && el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) v = false;
    if (v) { const r = el.getBoundingClientRect(); if (r.width < 0.5 && r.height < 0.5) v = false; }
    vis.set(el, v);
    return v;
  };
  const MUL = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };
  let n = 0;
  for (const root of roots) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const el = t.parentElement;
      if (!el || done.has(el) || !/\S/.test(t.data)) continue;
      done.add(el);
      if (!seen(el)) continue;
      n++;
      const own = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.data).join(''), hit = new Set();
      if (/\d(?:\.\d+)?e[+-]\d/i.test(own)) hit.add('exp');
      if (/\bNaN\b/.test(own)) hit.add('nan');
      if (/\bInfinity\b/.test(own)) hit.add('inf');
      if (/\bundefined\b/.test(own)) hit.add('undef');
      if (/\bnull\b/.test(own)) hit.add('null');
      if (/\$\s*\$/.test(el.textContent)) hit.add('dollar2');
      for (const m of own.matchAll(/(\d+)\.(\d+)/g)) { const fr = /^0+$/.test(m[1]) ? m[2].replace(/^0+/, '') : m[2]; if (fr.length > 4) { hit.add('dec'); break; } }
      if ((el.tagName.toLowerCase() === 'text' && !el.matches('.hs-offl, .hs-bl')) || el.matches('.yax > span')) {
        const m = /^[−-]?\$([\d.,]+)\s*([KMBT]?)$/.exec(own.trim());
        if (m && +m[1].replace(/,/g, '') * (MUL[m[2]] || 1) > 1e12) hit.add('tick');
      }
      for (const k of hit) { kinds[k]++; if (!opts.safe && ex.length < 8) ex.push(`${k}: ${own.trim().replace(/\s+/g, ' ').slice(0, 48)}`); }
    }
  }
  return { n, bad: Object.values(kinds).reduce((a, b) => a + b, 0), kinds, ex };
};

// v0.8.5 (the owner: "a huge orange column … overlaps multiple charts"): a marker or decorative line in History (anything drawn as
// a thin vertical line in the chart stack: the day picked, a drag's band edge) must stay inside its own chart's plot: never over
// a chart title, a button, the date axis or another chart's area. Returns { n: lines seen, bad: [{ kind }] } (kinds only).
export const MARK_LINES = (opts = {}) => {
  const st = document.querySelector(opts.root || '#ws .hs-stack');
  if (!st) return { n: 0, bad: [] };
  const box = (e) => e.getBoundingClientRect(), on = (e) => e.getClientRects().length > 0 && !e.closest('[hidden]') && getComputedStyle(e).visibility !== 'hidden';
  const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.25 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1; // a line is 1 px wide
  // a button as drawn: its box when it paints one (a background or a border), else its text's lines (a title's word keeps a 44 px
  // tap box that reaches into the plot under it, unseen)
  const paint = (b) => {
    const cs = getComputedStyle(b), solid = (c) => c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c);
    if (solid(cs.backgroundColor) || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderLeftWidth) > 0) return [box(b)];
    const rg = document.createRange(); rg.selectNodeContents(b);
    return [...rg.getClientRects()].filter((x) => x.width > 0.5 && x.height > 0.5);
  };
  const thin = (e) => { const cs = getComputedStyle(e), r = box(e); return cs.position === 'absolute' && r.width <= 3 && r.height >= 12; };
  const lines = [...st.querySelectorAll('*')].filter((e) => !e.closest('svg') && on(e) && thin(e));
  const bad = [];
  for (const l of lines) {
    const r = box(l), own = l.closest('.hs-ch');
    const pad = (x) => ({ left: x.left - 0.5, right: x.right + 0.5, top: x.top, bottom: x.bottom });
    for (const t of st.querySelectorAll('.hs-ct')) if (on(t) && hit(r, box(t))) bad.push({ kind: 'title' });
    for (const b of st.querySelectorAll('button, [role="button"]')) if (on(b) && paint(b).some((x) => hit(r, x))) bad.push({ kind: 'button', what: b.dataset.act || String(b.className).split(' ')[0] });
    for (const c of st.querySelectorAll('.hs-ch')) { const s = c.querySelector('.hs-svg'); if (c !== own && s && on(s) && hit(r, pad(box(s)))) bad.push({ kind: 'chart' }); }
    const ax = st.querySelector('.hs-ax'); if (ax && on(ax) && hit(r, box(ax))) bad.push({ kind: 'axis' });
  }
  return { n: lines.length, bad };
};

// v0.8.5 (the owner: "the day card covers the charts"): an element that sticks or is fixed (position sticky or fixed) must not sit
// over a chart's plot or its axis labels as the view scrolls. Run it with a chart scrolled to the top of its scroll box; the
// bottom bar and the pop-up layers are left out (they float on purpose, and a chart scrolls out from under the bar).
export const STICKY_COVER = (opts = {}) => {
  const root = document.querySelector(opts.root || '#ws');
  if (!root) return { n: 0, bad: [] };
  const SKIP = '#bbar, #bmore, #hx, #hxtip, #hxring, #ebw, .ebsheet, #totop, #pop, #ctip';
  const on = (e) => e.getClientRects().length > 0 && !e.closest('[hidden]') && getComputedStyle(e).visibility !== 'hidden';
  const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const charts = [...root.querySelectorAll(opts.charts || '.hs-svg svg, .hs-ax svg, .yax')].filter(on);
  const stick = [...root.querySelectorAll('*')].filter((e) => {
    if (e.closest(SKIP) || !on(e)) return false;
    const p = getComputedStyle(e).position;
    return p === 'sticky' || (p === 'fixed' && e.getBoundingClientRect().bottom < innerHeight - 2); // a bar fixed at the bottom (the workspace's tabs on a phone) is the legend check's
  });
  // what a box still shows of the element: its rect cut by every ancestor that clips (a sticky day column inside the day table's
  // own scroll box never reaches past that box; WebKit reports such a cell where it would sit unclipped)
  const shown = (e) => {
    const r = e.getBoundingClientRect(), o = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (let a = e.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const q = a.getBoundingClientRect();
      o.left = Math.max(o.left, q.left); o.top = Math.max(o.top, q.top); o.right = Math.min(o.right, q.right); o.bottom = Math.min(o.bottom, q.bottom);
    }
    return o;
  };
  const bad = [];
  for (const s of stick) for (const c of charts) if (!s.contains(c) && !c.contains(s) && hit(shown(s), c.getBoundingClientRect())) bad.push({ kind: (s.id ? '#' + s.id : s.tagName.toLowerCase() + '.' + String(s.className).split(' ')[0]) + ' over ' + (c.closest('[data-svg]') ? 'chart ' + c.closest('[data-svg]').dataset.svg : 'an axis') });
  return { n: stick.length, bad };
};

// v0.8.7 (the visual audit of 12 Dec 2026, made-up data at 360…1920 in both looks): text cut short with an ellipsis that a
// reader has no way to read whole: no title, aria-label or hold-to-explain (data-x) on the cut box or up to five levels above
// it, and not inside a control (a button or a link names itself). On v0.8.6 a similar pool's "0.30% · Uni v3" read
// "0.30% · U…" on a phone, History's day card cut a tier's "vol · TVL · fee APR" line to "…", and the replay's strip cut
// "$1,000 · entry −$1.83 aside" at 768 px. Returns { n: texts read, bad: [{ what, px }] } (element kinds and pixels only).
export const ELLIPSIS_CUT = (opts = {}) => {
  const roots = [].concat(opts.root || 'body').flatMap((s) => [...document.querySelectorAll(s)]);
  const cls = (el) => (typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '') || '';
  const name = (el) => (el.id ? '#' + el.id : el.tagName.toLowerCase() + (cls(el) ? '.' + cls(el) : ''));
  const bad = [], done = new Set();
  let n = 0;
  for (const root of roots) {
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (t) => (t.nodeValue.trim() ? 1 : 2) });
    for (let t; (t = tw.nextNode());) {
      const el = t.parentElement;
      if (!el || el.closest('[hidden], svg, script, style') || !el.getClientRects().length) continue;
      if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      n++;
      for (let a = el, k = 0; a && a !== document.body && k < 4; a = a.parentElement, k++) {
        if (getComputedStyle(a).textOverflow !== 'ellipsis' || a.scrollWidth <= a.clientWidth + 1) continue;
        if (done.has(a)) break;
        done.add(a);
        let named = false;
        for (let b = a, j = 0; b && b !== document.body && j < 6; b = b.parentElement, j++) if (b.title || b.getAttribute('aria-label') || (b.dataset && b.dataset.x) || b.matches('button, a[href], [role="button"]')) { named = true; break; }
        if (!named) bad.push({ what: (a.parentElement ? name(a.parentElement) + ' > ' : '') + name(a), px: a.scrollWidth - a.clientWidth });
        break;
      }
    }
  }
  return { n, bad };
};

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

// v0.9.2 (the owner's iPhone and laptop, 15 Dec 2026: "overlapping texts across the dashboard … the close button seems to be laying
// over the edge of that slide"): what TEXT_OVERLAP never looked at, as it compares only things in one layer that stick alike.
// The live audit reported "overlap: 0 findings" on v0.9.1 while the pool panel's Close sat on its head's bottom rule on a phone, 6 px
// from the panel's top on a laptop, the note's and the explanation card's ✕ hung past their cards' padding, and the map's hover card
// lay over the map's own labels and buttons. Over every visible element under opts.root (default the body) it reports
//   closeedge  a panel's Close (Close, Done, ✕, a "Close …" label) less than 8 px inside the edge of the panel it closes (the part of
//              the panel the screen shows, less the safe area: the notch, the home bar), on a border line of a box inside the panel
//              (the head's bottom rule) or within 2 px of one, or under the panel's scrollbar
//   sticky     an element that sticks (position: sticky) over a text or a control: at rest (neither it nor a sticky box around it
//              holds on: its scroll box at the start), when what it covers sticks as well, or see-through (no solid background
//              between them); covering what scrolled under it from a solid background is what sticking is for, and so is a stuck
//              bar's own text over what scrolled under it
//   hovercard  the chart note (#ctip) over its chart's own labels and buttons: the "parked" and "beyond" labels, the price pill, the
//              ticks, the toolbar, the title (it may cover the bars it describes, never what names them)
//   spill      text running out of the box that holds it (a cell, a chip, a card's line) with nothing cutting it: past its padding into
//              the border or the neighbour: past the inner edge of the box that draws it (a tile, a cell, a chip), or more than 6 px
//              past its own box, the box's own scroll width confirming it (a glyph's overhang is not a spill; v0.9.1's bench figure ran
//              8 px out on a phone); TEXT_OVERLAP sees it only when the neighbour has text right there
// The test pages' MOCKUP ribbons are left out (made-up data only; the live page has none).
// opts.safe: element kinds (tag and first class) and pixels only, never text (the live audit, real data). opts.only: kinds to report.
export const EDGES = (opts = {}) => {
  const out = [], root = (opts.root && document.querySelector(opts.root)) || document.body;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const cls = (el) => (typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '').trim().split(/\s+/)[0] || '';
  const desc = (el, txt) => (el.id ? '#' + el.id : el.tagName.toLowerCase() + (cls(el) ? '.' + cls(el) : '')) + (txt && !opts.safe ? ' "' + String(txt).trim().replace(/\s+/g, ' ').slice(0, 24) + '"' : '');
  const alpha = (c) => { if (!c || c === 'transparent') return 0; const m = /rgba?\(([^)]*)\)/.exec(c); if (m) { const p = m[1].split(/[,/\s]+/).filter(Boolean); return p.length > 3 ? (p[3].endsWith('%') ? parseFloat(p[3]) / 100 : parseFloat(p[3])) : 1; } const s = /\/\s*([\d.]+%?)\s*\)$/.exec(c); return s ? (s[1].endsWith('%') ? parseFloat(s[1]) / 100 : parseFloat(s[1])) : 1; };
  const seen = (el) => {
    if (!el || el.closest('[hidden], template, script, style, noscript')) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const R = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const meet = (a, b, d = 0) => { const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); return w > d && h > d ? { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) } : null; };
  // what an element's box still shows: cut by every ancestor that clips, and by the screen
  const shown = (el, r0, screen = true) => {
    let r = R(r0 || el.getBoundingClientRect());
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') { if (cs.position === 'fixed') break; continue; }
      const q = a.getBoundingClientRect(), bl = a.clientLeft || 0, bt = a.clientTop || 0;
      const c = a.tagName.toLowerCase() === 'svg' ? q : { left: q.left + bl, top: q.top + bt, right: q.left + bl + (a.clientWidth || q.width), bottom: q.top + bt + (a.clientHeight || q.height) };
      r = { left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom) };
      if (r.right - r.left < 0.5 || r.bottom - r.top < 0.5) return null;
      if (cs.position === 'fixed') break;
    }
    if (screen) r = { left: Math.max(r.left, 0), top: Math.max(r.top, 0), right: Math.min(r.right, vw), bottom: Math.min(r.bottom, vh) };
    return r.right - r.left >= 0.5 && r.bottom - r.top >= 0.5 ? r : null;
  };
  // the safe area (a phone's notch, island and home bar; landscape sides): what env() gives the page
  const pr = document.createElement('div');
  pr.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
  document.documentElement.appendChild(pr);
  const pcs = getComputedStyle(pr), sa = { t: parseFloat(pcs.paddingTop) || 0, r: parseFloat(pcs.paddingRight) || 0, b: parseFloat(pcs.paddingBottom) || 0, l: parseFloat(pcs.paddingLeft) || 0 };
  pr.remove();
  const want = (k) => !opts.only || opts.only.includes(k);
  // texts (their line boxes, trimmed of the font's leading) and controls (their boxes) under the root
  const CTL = 'button, a[href], [role="button"], [role="tab"], input:not([type="hidden"]), select, textarea, summary';
  const items = [];
  {
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.nodeValue.trim() ? 1 : 2) });
    const vis = new Map(), on = (el) => { if (!vis.has(el)) vis.set(el, seen(el) && getComputedStyle(el).visibility !== 'hidden'); return vis.get(el); };
    for (let n; (n = tw.nextNode());) {
      const el = n.parentElement;
      if (!el || !on(el) || el.closest('#shot-rib, #bb-rib, .ribbon')) continue;
      const svgT = el.closest('svg') ? el.closest('text') || el : null;
      let rects;
      if (svgT) rects = [svgT.getBoundingClientRect()];
      else { const rg = document.createRange(); rg.selectNodeContents(n); rects = [...rg.getClientRects()]; }
      for (const r of rects) { if (r.width < 1 || r.height < 1) continue; const h = r.bottom - r.top; items.push({ el: svgT || el, txt: n.nodeValue, r: { left: r.left + 0.5, right: r.right - 0.5, top: r.top + h * 0.16, bottom: r.bottom - h * 0.16 }, node: svgT ? null : n }); }
    }
    // a control by the boxes it paints (its tap box can be larger and see-through: that part is not drawn), as TEXT_OVERLAP
    const paints = (e) => { const cs = getComputedStyle(e); if (alpha(cs.backgroundColor) >= 0.04 || cs.backgroundImage !== 'none') return true; return ['Top', 'Right', 'Bottom', 'Left'].some((x) => parseFloat(cs['border' + x + 'Width']) >= 0.5 && !/none|hidden/.test(cs['border' + x + 'Style']) && alpha(cs['border' + x + 'Color']) >= 0.04); };
    for (const c of root.querySelectorAll(CTL)) {
      if (c.closest('svg') || !on(c)) continue;
      const fld = c.matches('input, select, textarea'), boxes = fld || paints(c) ? [c.getBoundingClientRect()] : [...c.querySelectorAll('*')].filter((d) => !d.closest('svg') && d.closest(CTL) === c && on(d) && paints(d)).map((d) => d.getBoundingClientRect()).slice(0, 8);
      for (const r of boxes) if (r.width >= 2 && r.height >= 2) items.push({ el: c, ctl: true, txt: c.getAttribute('aria-label') || c.textContent, r: { left: r.left + 1, right: r.right - 1, top: r.top + 1, bottom: r.bottom - 1 } });
    }
  }
  // ---- closeedge ----
  if (want('closeedge')) {
    const CLOSE = '[data-act$="close"], [data-act$="-x"], [data-act="close-detail"], [data-act="g-done"], .pop-x, [aria-label^="Close"]';
    for (const c of root.querySelectorAll(CLOSE)) {
      if (!seen(c) || c.closest('svg')) continue;
      const t = (c.textContent || '').replace(/[︎️]/g, '').trim();
      if (!(/^(close|done|✕|×|x)?$/i.test(t) || /^close\b/i.test(c.getAttribute('aria-label') || ''))) continue; // "Go to the dashboard" and the like are not a panel's Close
      let panel = null;
      for (let a = c.parentElement; a && a !== document.body; a = a.parentElement) {
        if (a.matches('[role="dialog"], [role="tooltip"]')) { panel = a; break; }
        const cs = getComputedStyle(a), br = parseFloat(cs.borderTopLeftRadius) || 0;
        if ((alpha(cs.backgroundColor) >= 0.5 || cs.backgroundImage !== 'none') && (br >= 4 || /fixed|absolute/.test(cs.position)) && a.getBoundingClientRect().width > c.getBoundingClientRect().width * 2) { panel = a; break; }
      }
      if (!panel) continue;
      const b = c.getBoundingClientRect(), pc = getComputedStyle(panel), q = panel.getBoundingClientRect();
      // the panel as seen: on the screen, out of the safe area, inside its own border
      const v = { left: Math.max(q.left + (parseFloat(pc.borderLeftWidth) || 0), sa.l), top: Math.max(q.top + (parseFloat(pc.borderTopWidth) || 0), sa.t), right: Math.min(q.right - (parseFloat(pc.borderRightWidth) || 0), vw - sa.r), bottom: Math.min(q.bottom - (parseFloat(pc.borderBottomWidth) || 0), vh - sa.b) };
      // a panel that scrolls (its body) carries Close only in its pinned head: Close scrolled out of view is no fault
      const sb = shown(c);
      if (!sb) continue;
      const gaps = { left: b.left - v.left, right: v.right - b.right, top: b.top - v.top, bottom: v.bottom - b.bottom };
      const low = Object.entries(gaps).filter(([, g]) => g < 7.5).sort((x, y) => x[1] - y[1]);
      if (low.length) out.push({ kind: 'closeedge', sec: desc(panel), a: desc(c, t || c.getAttribute('aria-label')), b: `${low[0][0]} ${Math.round(low[0][1])}px` });
      // the border lines of the boxes between it and the panel (a head's bottom rule): never under Close, 2 px clear of it
      for (let a = c.parentElement; a && a !== panel; a = a.parentElement) {
        const cs = getComputedStyle(a), ar = a.getBoundingClientRect();
        for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
          const w = parseFloat(cs['border' + s + 'Width']) || 0;
          if (w < 0.5 || /none|hidden/.test(cs['border' + s + 'Style']) || alpha(cs['border' + s + 'Color']) < 0.04) continue;
          const g = s === 'Top' ? b.top - (ar.top + w) : s === 'Bottom' ? ar.bottom - w - b.bottom : s === 'Left' ? b.left - (ar.left + w) : ar.right - w - b.right;
          if (g < 1.5) { out.push({ kind: 'closeedge', sec: desc(panel), a: desc(c, t || c.getAttribute('aria-label')), b: `${s.toLowerCase()} rule of ${desc(a)} ${Math.round(g)}px` }); break; }
        }
      }
      // a scrollbar drawn by the panel or a box inside it that holds Close
      for (let a = c.parentElement; a && a !== panel.parentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (!/auto|scroll/.test(cs.overflowY)) continue;
        const ar = a.getBoundingClientRect(), bw = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0), sbw = a.offsetWidth - a.clientWidth - bw;
        if (sbw > 0.5 && b.right > ar.right - (parseFloat(cs.borderRightWidth) || 0) - sbw + 0.5) out.push({ kind: 'closeedge', sec: desc(panel), a: desc(c, t), b: `under the scrollbar of ${desc(a)}` });
      }
    }
  }
  // ---- sticky ----
  if (want('sticky')) {
    const stick = [...root.querySelectorAll('*')].filter((e) => !e.closest('svg') && getComputedStyle(e).position === 'sticky' && seen(e));
    const stuckOf = new Map();
    const stuck = (s) => { // displaced from where it would sit without sticking: it holds on while its box scrolls
      if (stuckOf.has(s)) return stuckOf.get(s);
      const r1 = s.getBoundingClientRect(), old = s.style.getPropertyValue('position'), pri = s.style.getPropertyPriority('position');
      s.style.setProperty('position', 'static', 'important');
      const r0 = s.getBoundingClientRect();
      if (old) s.style.setProperty('position', old, pri); else s.style.removeProperty('position');
      const v = Math.abs(r1.top - r0.top) > 0.5 || Math.abs(r1.left - r0.left) > 0.5;
      stuckOf.set(s, v);
      return v;
    };
    const stSet = new Set(stick), stOf = (el) => { for (let a = el; a && a !== document.body; a = a.parentElement) if (stSet.has(a)) return a; return null; };
    const held = (s) => { for (let a = s; a && a !== document.body; a = a.parentElement) if (stSet.has(a) && stuck(a)) return true; return false; }; // it, or a sticky box around it, holds on (the All pools header copy's first cell)
    const lay = new Map(), layerOf = (el) => { if (lay.has(el)) return lay.get(el); let l = null; for (let a = el; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).position === 'fixed') { l = a; break; } lay.set(el, l); return l; };
    const done = new Set();
    for (const s of stick) {
      const sb = shown(s);
      if (!sb) continue;
      for (const it of items) {
        const m = meet(it.r, sb, 1);
        if (!m || s.contains(it.el) || it.el.contains(s)) continue;
        const ist = stOf(it.el);
        if (ist && (ist.contains(s) || s.contains(ist))) continue;
        if (layerOf(s) !== layerOf(it.el)) continue; // one floating layer over another (the workspace over the page) is intended
        const x = (m.left + m.right) / 2, y = (m.top + m.bottom) / 2, st = document.elementsFromPoint(x, y);
        if (!st.length || !(s.contains(st[0]) || it.el.contains(st[0]) || (st[0].contains(s) && st[0].contains(it.el)))) continue; // under something else
        const iS = st.findIndex((e) => s.contains(e)), iT = st.findIndex((e) => e === it.el || it.el.contains(e));
        let bad = null;
        if (iS >= 0 && (iT < 0 || iS < iT)) { // the sticky box drawn over it
          const solid = st.slice(iS, iT < 0 ? st.length : iT).some((e) => s.contains(e) && (alpha(getComputedStyle(e).backgroundColor) >= 0.9 || /^(canvas|img|video)$/i.test(e.tagName)));
          if (!solid) bad = 'see-through';
          else if (ist && held(ist)) bad = 'both stuck';
          else if (!held(s)) bad = 'at rest';
        } else if (iT >= 0) { // drawn over the sticky box: fine where what is drawn sticks and holds on itself (the bar on top over a
          if (ist && held(ist)) continue; // row's first cell), else only where the box has nothing of its own and doesn't hold on
          if (held(s)) bad = 'over it';
          else if (items.some((o) => o !== it && s.contains(o.el) && meet(o.r, it.r, 1))) bad = 'on its text';
        }
        if (!bad) continue;
        const k = desc(s) + '|' + desc(it.el) + '|' + bad;
        if (done.has(k)) continue;
        done.add(k);
        out.push({ kind: 'sticky', sec: desc(s), a: desc(it.el, it.txt), b: bad });
      }
    }
  }
  // ---- hovercard ----
  if (want('hovercard')) {
    const tip = document.querySelector('#ctip');
    const cur = document.querySelector('.pz-cur'), host = cur && cur.parentElement;
    if (tip && !tip.hidden && seen(tip) && host) {
      const tr = tip.getBoundingClientRect(), box = host.closest('[data-chartbox]') || host;
      for (const it of items) {
        if (!box.contains(it.el) || tip.contains(it.el)) continue;
        if (!it.ctl && !it.el.closest('svg text, .mlab, .cpill, .bylab, .frlab, .tick, .pz-end, .lbl, h2, h3, h4, .hs-ct, .yax, .legend, [class*="lab"]') && host.contains(it.el)) continue; // bars' own marks
        if (meet(it.r, tr, 1)) out.push({ kind: 'hovercard', sec: desc(box), a: desc(it.el, it.txt), b: desc(tip) });
      }
    }
  }
  // ---- spill ----
  if (want('spill')) {
    const done = new Set(), blk = new Map(), blockOf = (el) => { if (blk.has(el)) return blk.get(el); let b = el; while (b && b !== document.body && /^(inline|contents)$/.test(getComputedStyle(b).display)) b = b.parentElement; blk.set(el, b); return b; };
    for (const it of items) {
      if (!it.node || it.ctl) continue;
      const b = blockOf(it.el);
      if (!b || b === document.body || done.has(b)) continue;
      const cs = getComputedStyle(b);
      if (cs.overflowX !== 'visible' || cs.textOverflow === 'ellipsis') continue; // a box that clips or scrolls: TEXT_OVERLAP's "clip"
      const q = b.getBoundingClientRect(), L = q.left + (parseFloat(cs.borderLeftWidth) || 0), Rr = q.right - (parseFloat(cs.borderRightWidth) || 0);
      const over = Math.max(it.r.right + 0.5 - Rr, L - (it.r.left - 0.5));
      if (over <= 2 || b.scrollWidth <= b.clientWidth + 1) continue;
      // past the box it sits in by more than 6 px, or past the inner edge of the box that draws it (the tile, the cell, the chip)
      let pc = b;
      while (pc && pc !== document.body && !(alpha(getComputedStyle(pc).backgroundColor) >= 0.5 || ['Left', 'Right'].some((x) => parseFloat(getComputedStyle(pc)['border' + x + 'Width']) >= 0.5))) pc = pc.parentElement;
      const pq = pc && pc !== document.body ? pc.getBoundingClientRect() : null, pcs = pq && getComputedStyle(pc);
      const overP = pq ? Math.max(it.r.right + 0.5 - (pq.right - (parseFloat(pcs.borderRightWidth) || 0)), pq.left + (parseFloat(pcs.borderLeftWidth) || 0) - (it.r.left - 0.5)) : over;
      if (over <= 6 && overP <= 0.5) continue;
      if (!shown(b, { left: Math.min(it.r.left, q.left), top: it.r.top, right: Math.max(it.r.right, q.right), bottom: it.r.bottom }, false)) continue; // the whole page: a box below the fold spills too
      done.add(b);
      out.push({ kind: 'spill', sec: desc(b.closest('[data-chartbox], section[id], #sheet, #ws, #gemwhy, #hx, #pop, #bmore, header, footer') || b), a: desc(b, it.txt), b: `${Math.round(over)}px` });
    }
  }
  return out;
};

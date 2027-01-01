// Family tree drawing, shared by the cow, bull and calf pages.
(function () {
  'use strict';
  const { el } = window.FT, W = 156, H = 62, GX = 22, GY = 74, NS = 'http://www.w3.org/2000/svg';

  const PAD = 12, PACK = 5; // five or more calves of the same parents, without young of their own, share one frame

  // Place animals in rows: parents always above their children, families kept close together.
  function layout(nodes, edges, self) {
    const kids = {}, par = {}; nodes.forEach(n => { kids[n._id] = 0; par[n._id] = []; });
    edges.forEach(e => { kids[e.from]++; par[e.to].push(e.from); });
    const same = {}; nodes.forEach(n => { if (!kids[n._id] && par[n._id].length && n._id !== self) { const k = [...par[n._id]].sort().join('+'); (same[k] = same[k] || []).push(n._id); } });
    // A unit is one animal, or one frame full of brothers and sisters
    const units = {}, unitOf = {};
    Object.entries(same).forEach(([k, m]) => {
      if (m.length < PACK) return;
      const cols = Math.min(6, Math.max(3, Math.ceil(Math.sqrt(m.length * 1.2)))), id = 'pack:' + k;
      units[id] = { members: m, cols, w: cols * (W + GX) - GX + PAD * 2, h: Math.ceil(m.length / cols) * (H + GX) - GX + PAD * 2 + 8 }; m.forEach(x => { unitOf[x] = id; });
    });
    nodes.forEach(n => { if (!unitOf[n._id]) { unitOf[n._id] = n._id; units[n._id] = { members: [n._id], w: W, h: H }; } });
    const ids = [...new Set(nodes.map(n => unitOf[n._id]))], up = {}, down = {}, level = {};
    ids.forEach(i => { up[i] = []; down[i] = []; });
    edges.forEach(e => { const a = unitOf[e.from], b = unitOf[e.to]; if (!up[b].includes(a)) { up[b].push(a); down[a].push(b); } });
    const order = [], left = {}; ids.forEach(i => { left[i] = up[i].length; });
    const ready = ids.filter(i => !left[i]);
    while (ready.length) { const i = ready.shift(); order.push(i); level[i] = Math.max(-1, ...up[i].map(p => level[p])) + 1; down[i].forEach(c => { if (!--left[c]) ready.push(c); }); }
    [...order].reverse().forEach(i => { if (down[i].length) level[i] = Math.min(...down[i].map(c => level[c])) - 1; });
    const rows = [], base = Math.min(...order.map(i => level[i]));
    order.forEach(i => { const l = level[i] - base; (rows[l] = rows[l] || []).push(i); });
    // x is the middle of a unit; steps() gives the smallest distance of each unit to the first one in its row
    const steps = r => { let s = 0; return r.map((i, k) => (k ? (s += (units[r[k - 1]].w + units[i].w) / 2 + GX) : 0)); };
    const x = {}; rows.forEach(r => { const s = steps(r), mid = s[s.length - 1] / 2; r.forEach((i, k) => { x[i] = s[k] - mid; }); });
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    for (let pass = 0; pass < 24; pass++) {
      const goDown = pass % 2 === 0;
      (goDown ? rows : [...rows].reverse()).forEach(r => {
        const want = {};
        r.forEach(i => { const near = pass > 20 ? [...up[i], ...down[i]] : goDown ? up[i] : down[i]; want[i] = near.length ? mean(near.map(n => x[n])) : x[i]; });
        r.sort((a, b) => want[a] - want[b] || x[a] - x[b]);
        // nearest positions to the wanted ones without overlapping
        const blocks = [], s = steps(r);
        r.forEach((i, k) => { let b = { sum: want[i] - s[k], n: 1 }; while (blocks.length && blocks[blocks.length - 1].sum / blocks[blocks.length - 1].n >= b.sum / b.n) { const p = blocks.pop(); b = { sum: b.sum + p.sum, n: b.n + p.n }; } blocks.push(b); });
        let k = 0; blocks.forEach(b => { for (let j = 0; j < b.n; j++, k++) x[r[k]] = b.sum / b.n + s[k]; });
      });
    }
    const pos = {}, packs = {}; let y = 0;
    rows.forEach(r => {
      r.forEach(i => {
        const u = units[i], x0 = x[i] - u.w / 2;
        if (!u.cols) { pos[i] = { x: x0, y }; return; }
        packs[i] = { x: x0, y, w: u.w, h: u.h, members: u.members };
        u.members.forEach((m, k) => { pos[m] = { x: x0 + PAD + (k % u.cols) * (W + GX), y: y + PAD + 8 + Math.floor(k / u.cols) * (H + GX) }; });
      });
      y += Math.max(...r.map(i => units[i].h)) + GY;
    });
    return { pos, packs };
  }

  // The close family in words, above the drawing
  function kin(root, data) {
    const box = root.querySelector('.tree-kin'), me = data.nodes.find(n => n._id === data.self), of = g => data.nodes.filter(n => n.group === g);
    const parents = of('parents'), rows = [['Parents', parents], ['Brothers and sisters', of('siblings')], ['Sons and daughters', of('children')], ['Had young with', of('partners')], ['Grandparents and older', of('above')], ['Grandchildren and younger', of('below')]];
    const chip = n => el(n.missing ? 'span' : 'a', { class: `kin ${n.type}${n.left ? ' gone' : ''}${n.missing ? ' missing' : ''}`, href: n.missing ? null : `/profile/${n.type}/${n._id}` }, el('strong', { text: n.label }), el('small', { text: n.relation + (n.left ? ', ' + n.left : '') }));
    box.replaceChildren(...rows.map(([title, list], i) => {
      if (!list.length && i > 2) return null;
      const cell = el('dd', {}, ...list.slice(0, 10).map(chip));
      if (list.length > 10) { const more = el('button', { type: 'button', class: 'btn muted btn-sm', text: `Show all ${list.length}`, onclick: () => { more.remove(); cell.append(...list.slice(10).map(chip)); } }); cell.append(more); }
      if (i === 0 && parents.length < 2) {
        const need = parents.length ? (parents[0].type === 'cow' ? 'father' : 'mother') : 'mother or father';
        cell.append(el('span', { class: 'kin-none' }, `No ${need} written down. `, el('a', { href: `/cattle-registry?edit=${me.type}:${me._id}`, text: 'Add in the registry' })));
      } else if (!list.length) cell.append(el('span', { class: 'kin-none', text: 'None known' }));
      return el('div', {}, el('dt', { text: title }), cell);
    }).filter(Boolean));
  }

  function start(root) {
    const view = root.querySelector('.tree-view'), msg = root.querySelector('.tree-msg'), who = root.querySelector('[data-tree=who]'), full = root.querySelector('[data-tree=full]');
    const stage = el('div', { class: 'tree-stage' }), svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'tree-lines'); stage.append(svg); view.append(stage);
    let data, everyone = true, pos = {}, packs = {}, frames = {}, boxes = {}, lines = [], scale = 1, tx = 0, ty = 0, moved = false;

    const paint = () => { stage.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
    const clamp = s => Math.max(0.08, Math.min(2, s));
    function zoom(f, cx = view.clientWidth / 2, cy = view.clientHeight / 2) { const s = clamp(scale * f); tx = cx - (cx - tx) * s / scale; ty = cy - (cy - ty) * s / scale; scale = s; moved = true; paint(); }
    function bounds() { const p = [...Object.values(pos), ...Object.values(packs)], x0 = Math.min(...p.map(a => a.x)), y0 = Math.min(...p.map(a => a.y)); return { x0, y0, w: Math.max(...p.map(a => a.x + (a.w || W))) - x0, h: Math.max(...p.map(a => a.y + (a.h || H))) - y0 }; }
    function fit() { const b = bounds(), pad = 28; scale = clamp(Math.min((view.clientWidth - pad * 2) / b.w, (view.clientHeight - pad * 2) / b.h, 1)); tx = (view.clientWidth - b.w * scale) / 2 - b.x0 * scale; ty = (view.clientHeight - b.h * scale) / 2 - b.y0 * scale; paint(); }
    function centre() { const p = pos[data.self]; scale = 0.7; tx = view.clientWidth / 2 - (p.x + W / 2) * scale; ty = view.clientHeight / 2 - (p.y + H / 2) * scale; paint(); }
    // Whole tree if it stays readable, otherwise start at this animal
    function open() { moved = false; fit(); if (scale < 0.42) centre(); }
    function drawLines() { lines.forEach(l => { const a = pos[l.from], b = packs[l.pack] || pos[l.to[0]], x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + (b.w || W) / 2, y2 = b.y, m = Math.max(18, Math.abs(y2 - y1) / 2); l.path.setAttribute('d', `M${x1} ${y1}C${x1} ${y1 + m} ${x2} ${y2 - m} ${x2} ${y2}`); }); }
    function highlight(id) {
      const on = new Set(id ? [id] : []);
      const follow = (next, row = [id]) => { while (row.length) { const found = []; lines.forEach(l => next(l, row).forEach(x => { if (!on.has(x)) { on.add(x); found.push(x); } })); row = found; } };
      if (id) { follow((l, row) => (l.to.some(x => row.includes(x)) ? [l.from] : [])); follow((l, row) => (row.includes(l.from) ? l.to : [])); }
      stage.classList.toggle('focus', !!id);
      Object.entries(boxes).forEach(([k, b]) => b.classList.toggle('on', on.has(k)));
      lines.forEach(l => l.path.classList.toggle('on', on.has(l.from) && l.to.some(x => on.has(x))));
    }

    function draw() {
      const nodes = data.nodes.filter(n => everyone || n.direct), ids = new Set(nodes.map(n => n._id));
      const edges = data.edges.filter(e => ids.has(e.from) && ids.has(e.to));
      [...Object.values(boxes), ...Object.values(frames)].forEach(b => b.remove()); svg.replaceChildren(); boxes = {}; frames = {}; lines = [];
      ({ pos, packs } = layout(nodes, edges, data.self));
      const packOf = {}; Object.entries(packs).forEach(([k, p]) => {
        p.members.forEach(m => { packOf[m] = k; });
        const f = frames[k] = el('div', { class: 'tree-pack' }); Object.assign(f.style, { left: p.x + 'px', top: p.y + 'px', width: p.w + 'px', height: p.h + 'px' }); stage.append(f);
      });
      const drawn = {};
      edges.forEach(e => {
        const pack = packOf[e.to], key = e.from + '>' + (pack || e.to);
        if (drawn[key]) return drawn[key].to.push(e.to);
        const path = document.createElementNS(NS, 'path'); path.setAttribute('class', e.relation); svg.append(path);
        lines.push(drawn[key] = { from: e.from, to: [e.to], pack, path });
      });
      nodes.forEach(n => {
        const info = [n.number && n.number !== n.label ? `#${n.number}` : '', n.race, n.isInsemination ? 'AI bull' : '', n.left || '', n.missing ? 'not in registry' : ''].filter(Boolean).join(' · ');
        const b = el(n.missing ? 'div' : 'a', { class: `tree-box ${n.type}${n._id === data.self ? ' self' : ''}${n.missing ? ' missing' : ''}${n.left ? ' gone' : ''}`, href: n.missing ? null : `/profile/${n.type}/${n._id}`, draggable: 'false', title: `${n.label}: ${n.relation}${n.dob ? ', born ' + window.fmtDay(n.dob) : ''}` },
          el('span', { class: 'tree-rel', text: n.relation }), el('strong', { text: n.label }), el('small', { text: info || n.type }));
        b.style.left = pos[n._id].x + 'px'; b.style.top = pos[n._id].y + 'px';
        b.addEventListener('mouseenter', () => highlight(n._id)); b.addEventListener('mouseleave', () => highlight(null));
        b.addEventListener('focus', () => highlight(n._id)); b.addEventListener('blur', () => highlight(null));
        boxes[n._id] = b; b.dataset.id = n._id; stage.append(b);
      });
      drawLines();
      view.style.setProperty('--tree-h', Math.max(220, Math.ceil(bounds().h) + 90) + 'px'); // a small family needs no big empty box
      const more = data.nodes.length - data.nodes.filter(n => n.direct).length;
      who.hidden = !more; who.textContent = everyone ? 'Close family only' : `Show all relatives (+${more})`;
      root.querySelector('.tree-count').textContent = nodes.length === 1 ? 'No family written down yet' : `${nodes.length} animals`;
    }

    // One finger or mouse: move the tree, or a box. Two fingers: zoom. A small move still counts as a click.
    const fingers = new Map(); let grab = null, dragged = false;
    view.addEventListener('pointerdown', ev => {
      if (ev.button) return;
      fingers.set(ev.pointerId, ev); dragged = fingers.size > 1 ? true : false;
      const b = ev.target.closest('.tree-box');
      grab = fingers.size > 1 ? null : { x: ev.clientX, y: ev.clientY, tx, ty, id: b && ev.pointerType === 'mouse' ? b.dataset.id : null };
      if (grab && grab.id) { // a frame moves as one
        const k = Object.keys(packs).find(x => packs[x].members.includes(grab.id));
        grab.moves = (k ? [[packs[k], frames[k]], ...packs[k].members.map(m => [pos[m], boxes[m]])] : [[pos[grab.id], boxes[grab.id]]]).map(([p, node]) => ({ p, node, x: p.x, y: p.y }));
      }
    });
    window.addEventListener('pointermove', ev => {
      if (!fingers.has(ev.pointerId)) return;
      if (fingers.size === 2) {
        const gap = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); };
        const before = gap(); fingers.set(ev.pointerId, ev); const [a, b] = [...fingers.values()], r = view.getBoundingClientRect();
        if (before) zoom(gap() / before, (a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top);
        return;
      }
      fingers.set(ev.pointerId, ev); if (!grab) return;
      const dx = ev.clientX - grab.x, dy = ev.clientY - grab.y;
      if (!dragged && Math.hypot(dx, dy) < 6) return;
      dragged = moved = true; view.classList.add('dragging');
      if (grab.id) { grab.moves.forEach(m => { m.p.x = m.x + dx / scale; m.p.y = m.y + dy / scale; m.node.style.left = m.p.x + 'px'; m.node.style.top = m.p.y + 'px'; }); drawLines(); }
      else { tx = grab.tx + dx; ty = grab.ty + dy; paint(); }
    });
    const release = ev => { fingers.delete(ev.pointerId); if (!fingers.size) { grab = null; view.classList.remove('dragging'); } else { const f = [...fingers.values()][0]; grab = { x: f.clientX, y: f.clientY, tx, ty }; } };
    window.addEventListener('pointerup', release); window.addEventListener('pointercancel', release);
    view.addEventListener('click', ev => { if (dragged) { ev.preventDefault(); ev.stopPropagation(); dragged = false; } }, true);
    view.addEventListener('dragstart', ev => ev.preventDefault());
    // The plain wheel keeps scrolling the page; Ctrl + wheel (or a touchpad pinch) zooms. In full screen the wheel zooms.
    view.addEventListener('wheel', ev => { if (!ev.ctrlKey && !ev.metaKey && !root.classList.contains('full')) return; ev.preventDefault(); const r = view.getBoundingClientRect(); zoom(Math.exp(-Math.max(-60, Math.min(60, ev.deltaY)) / 200), ev.clientX - r.left, ev.clientY - r.top); }, { passive: false });
    // Tab key: keep the chosen box visible
    view.addEventListener('focusin', ev => { const b = ev.target.closest('.tree-box'); view.scrollLeft = view.scrollTop = 0; if (!b || !b.matches(':focus-visible')) return; const r = b.getBoundingClientRect(), v = view.getBoundingClientRect(); if (r.left < v.left || r.right > v.right || r.top < v.top || r.bottom > v.bottom) { const p = pos[b.dataset.id]; tx = view.clientWidth / 2 - (p.x + W / 2) * scale; ty = view.clientHeight / 2 - (p.y + H / 2) * scale; paint(); } });

    const setFull = on => { root.classList.toggle('full', on); document.body.style.overflow = on ? 'hidden' : ''; full.textContent = on ? 'Close full screen' : 'Full screen'; if (data) fit(); };
    const act = { in: () => zoom(1.25), out: () => zoom(0.8), fit, reset: () => { draw(); open(); }, who: () => { everyone = !everyone; draw(); open(); }, full: () => setFull(!root.classList.contains('full')) };
    root.querySelectorAll('[data-tree]').forEach(b => b.addEventListener('click', () => data && act[b.dataset.tree]()));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && root.classList.contains('full')) setFull(false); });
    const sizeNow = () => view.clientWidth + 'x' + view.clientHeight; let size = sizeNow(); new ResizeObserver(() => { if (data && sizeNow() !== size) { size = sizeNow(); if (!moved) open(); } }).observe(view);

    const farm = new URLSearchParams(location.search).get('communityId');
    fetch(root.dataset.url + (farm ? '?communityId=' + encodeURIComponent(farm) : '')).then(r => { if (!r.ok) throw new Error(); return r.json(); }).then(d => { data = d; msg.remove(); kin(root, data); draw(); open(); })
      .catch(e => { console.error('Family tree:', e); msg.textContent = 'The family tree could not be loaded. Refresh the page to try again.'; });
  }
  document.querySelectorAll('.family-tree').forEach(start);
})();

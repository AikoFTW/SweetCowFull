// Family tree drawing, shared by the cow, bull and calf pages.
(function () {
  'use strict';
  const { el } = window.FT, W = 156, H = 62, GX = 22, GY = 74, NS = 'http://www.w3.org/2000/svg';

  // Place animals in rows: parents always above their children, families kept close together.
  function layout(nodes, edges) {
    const ids = nodes.map(n => n._id), up = {}, down = {}, level = {};
    ids.forEach(i => { up[i] = []; down[i] = []; });
    edges.forEach(e => { up[e.to].push(e.from); down[e.from].push(e.to); });
    const order = [], left = {}; ids.forEach(i => { left[i] = up[i].length; });
    const ready = ids.filter(i => !left[i]);
    while (ready.length) { const i = ready.shift(); order.push(i); level[i] = Math.max(-1, ...up[i].map(p => level[p])) + 1; down[i].forEach(c => { if (!--left[c]) ready.push(c); }); }
    [...order].reverse().forEach(i => { if (down[i].length) level[i] = Math.min(...down[i].map(c => level[c])) - 1; });
    const rows = [], base = Math.min(...order.map(i => level[i]));
    order.forEach(i => { const l = level[i] - base; (rows[l] = rows[l] || []).push(i); });
    const x = {}; rows.forEach(r => r.forEach((i, k) => { x[i] = (k - (r.length - 1) / 2) * (W + GX); }));
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    for (let pass = 0; pass < 24; pass++) {
      const goDown = pass % 2 === 0;
      (goDown ? rows : [...rows].reverse()).forEach(r => {
        const want = {};
        r.forEach(i => { const near = pass > 20 ? [...up[i], ...down[i]] : goDown ? up[i] : down[i]; want[i] = near.length ? mean(near.map(n => x[n])) : x[i]; });
        r.sort((a, b) => want[a] - want[b] || x[a] - x[b]);
        // nearest positions to the wanted ones without overlapping
        const blocks = [];
        r.forEach((i, k) => { let b = { sum: want[i] - k * (W + GX), n: 1 }; while (blocks.length && blocks[blocks.length - 1].sum / blocks[blocks.length - 1].n >= b.sum / b.n) { const p = blocks.pop(); b = { sum: b.sum + p.sum, n: b.n + p.n }; } blocks.push(b); });
        let k = 0; blocks.forEach(b => { for (let j = 0; j < b.n; j++, k++) x[r[k]] = b.sum / b.n + k * (W + GX); });
      });
    }
    const pos = {}; rows.forEach((r, l) => r.forEach(i => { pos[i] = { x: x[i], y: l * (H + GY) }; }));
    return pos;
  }

  function start(root) {
    const view = root.querySelector('.tree-view'), msg = root.querySelector('.tree-msg'), who = root.querySelector('[data-tree=who]'), full = root.querySelector('[data-tree=full]');
    const stage = el('div', { class: 'tree-stage' }), svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'tree-lines'); stage.append(svg); view.append(stage);
    let data, everyone = true, pos = {}, boxes = {}, lines = [], scale = 1, tx = 0, ty = 0, moved = false;

    const paint = () => { stage.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
    const clamp = s => Math.max(0.08, Math.min(2, s));
    function zoom(f, cx = view.clientWidth / 2, cy = view.clientHeight / 2) { const s = clamp(scale * f); tx = cx - (cx - tx) * s / scale; ty = cy - (cy - ty) * s / scale; scale = s; moved = true; paint(); }
    function bounds() { const p = Object.values(pos); const x0 = Math.min(...p.map(a => a.x)), y0 = Math.min(...p.map(a => a.y)); return { x0, y0, w: Math.max(...p.map(a => a.x)) + W - x0, h: Math.max(...p.map(a => a.y)) + H - y0 }; }
    function fit() { const b = bounds(), pad = 28; scale = clamp(Math.min((view.clientWidth - pad * 2) / b.w, (view.clientHeight - pad * 2) / b.h, 1)); tx = (view.clientWidth - b.w * scale) / 2 - b.x0 * scale; ty = (view.clientHeight - b.h * scale) / 2 - b.y0 * scale; paint(); }
    function centre() { const p = pos[data.self]; scale = 0.8; tx = view.clientWidth / 2 - (p.x + W / 2) * scale; ty = view.clientHeight / 2 - (p.y + H / 2) * scale; paint(); }
    // Whole tree if it stays readable, otherwise start at this animal
    function open() { moved = false; fit(); if (scale < 0.5) centre(); }
    function drawLines() { lines.forEach(l => { const a = pos[l.e.from], b = pos[l.e.to], x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + W / 2, y2 = b.y, m = Math.max(18, Math.abs(y2 - y1) / 2); l.path.setAttribute('d', `M${x1} ${y1}C${x1} ${y1 + m} ${x2} ${y2 - m} ${x2} ${y2}`); }); }
    function highlight(id) {
      const on = new Set(id ? [id] : []);
      if (id) [['to', 'from'], ['from', 'to']].forEach(([here, there]) => { let row = [id]; while (row.length) { const next = []; lines.forEach(l => { if (row.includes(l.e[here]) && !on.has(l.e[there])) { on.add(l.e[there]); next.push(l.e[there]); } }); row = next; } });
      stage.classList.toggle('focus', !!id);
      Object.entries(boxes).forEach(([k, b]) => b.classList.toggle('on', on.has(k)));
      lines.forEach(l => l.path.classList.toggle('on', on.has(l.e.from) && on.has(l.e.to)));
    }

    function draw() {
      const nodes = data.nodes.filter(n => everyone || n.direct), ids = new Set(nodes.map(n => n._id));
      const edges = data.edges.filter(e => ids.has(e.from) && ids.has(e.to));
      Object.values(boxes).forEach(b => b.remove()); svg.replaceChildren(); boxes = {}; lines = [];
      pos = layout(nodes, edges);
      edges.forEach(e => { const path = document.createElementNS(NS, 'path'); path.setAttribute('class', e.relation); svg.append(path); lines.push({ e, path }); });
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
      const more = data.nodes.length - data.nodes.filter(n => n.direct).length;
      who.hidden = !more; who.textContent = everyone ? 'Close family only' : `Show all relatives (+${more})`;
      root.querySelector('.tree-count').textContent = nodes.length === 1 ? 'No parents or offspring recorded yet.' : `${nodes.length} animals`;
    }

    // One finger or mouse: move the tree, or a box. Two fingers: zoom. A small move still counts as a click.
    const fingers = new Map(); let grab = null, dragged = false;
    view.addEventListener('pointerdown', ev => {
      if (ev.button) return;
      fingers.set(ev.pointerId, ev); dragged = fingers.size > 1 ? true : false;
      const b = ev.target.closest('.tree-box');
      grab = fingers.size > 1 ? null : { x: ev.clientX, y: ev.clientY, tx, ty, id: b && ev.pointerType === 'mouse' ? b.dataset.id : null };
      if (grab && grab.id) grab.p = { ...pos[grab.id] };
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
      if (grab.id) { const p = pos[grab.id]; p.x = grab.p.x + dx / scale; p.y = grab.p.y + dy / scale; boxes[grab.id].style.left = p.x + 'px'; boxes[grab.id].style.top = p.y + 'px'; drawLines(); }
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
    let width = view.clientWidth; new ResizeObserver(() => { if (data && view.clientWidth !== width) { width = view.clientWidth; if (!moved) open(); } }).observe(view);

    const farm = new URLSearchParams(location.search).get('communityId');
    fetch(root.dataset.url + (farm ? '?communityId=' + encodeURIComponent(farm) : '')).then(r => { if (!r.ok) throw new Error(); return r.json(); }).then(d => { data = d; msg.remove(); draw(); open(); })
      .catch(e => { console.error('Family tree:', e); msg.textContent = 'The family tree could not be loaded. Refresh the page to try again.'; });
  }
  document.querySelectorAll('.family-tree').forEach(start);
})();

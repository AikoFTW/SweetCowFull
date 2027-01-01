// Shared by every page: menu, dates, messages, confirmations, undo, and the "sold / died" window.
(function () {
  'use strict';
  const el = (tag, attrs, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    kids.flat().forEach(c => c != null && n.append(c));
    return n;
  };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Farm dates are plain days: always shown in UTC, so nobody sees the day before.
  const fmtDay = d => { const x = new Date(d); return d && !isNaN(x) ? x.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }) : 'N/A'; };
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  // ---- messages
  function toastBox() { return document.getElementById('ft-toasts') || document.body.appendChild(el('div', { id: 'ft-toasts', role: 'status', 'aria-live': 'polite' })); }
  function toast(message, { type = 'info', action, ms } = {}) {
    const item = el('div', { class: `ft-toast ${type}` }, el('span', { text: message }));
    const close = () => { item.classList.remove('in'); setTimeout(() => item.remove(), 200); };
    if (action) item.append(el('button', { type: 'button', text: action.label, onclick: () => { close(); action.run(); } }));
    item.addEventListener('click', close); // tap to put it away
    toastBox().append(item);
    requestAnimationFrame(() => item.classList.add('in'));
    setTimeout(close, ms || (action ? 9000 : type === 'error' ? 6000 : 3000));
  }

  // ---- windows
  function openModal(content, { onClose } = {}) {
    const before = document.activeElement;
    const box = el('div', { class: 'ft-modal-box', role: 'dialog', 'aria-modal': 'true' }, content);
    const wrap = el('div', { class: 'ft-modal' }, box);
    const close = () => {
      document.removeEventListener('keydown', onKey);
      wrap.classList.remove('in'); setTimeout(() => wrap.remove(), 180);
      if (before && before.focus) before.focus();
      if (onClose) onClose();
    };
    const onKey = e => {
      if (e.key === 'Escape') return close();
      if (e.key !== 'Tab') return;
      const f = [...box.querySelectorAll('button,input,select,textarea,a[href]')].filter(x => !x.disabled && x.offsetParent);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    wrap.addEventListener('mousedown', e => { if (e.target === wrap) close(); });
    document.addEventListener('keydown', onKey);
    document.body.append(wrap);
    requestAnimationFrame(() => wrap.classList.add('in'));
    return { box, close };
  }
  // Resolves true/false. `message` is plain text.
  function confirmBox(message, { title = 'Please confirm', ok = 'Confirm', danger = false } = {}) {
    return new Promise(resolve => {
      let answer = false;
      const yes = el('button', { type: 'button', class: `btn ${danger ? 'danger' : 'primary'}`, text: ok, onclick: () => { answer = true; m.close(); } });
      const m = openModal([
        el('h3', { text: title }), el('p', { text: message }),
        el('div', { class: 'ft-modal-actions' }, el('button', { type: 'button', class: 'btn muted', text: 'Cancel', onclick: () => m.close() }), yes),
      ], { onClose: () => resolve(answer) });
      yes.focus();
    });
  }

  // ---- requests
  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }
  async function undo(id) {
    try { const r = await post(`/history/${id}/undo`); toast(r.summary, { type: 'success' }); setTimeout(() => location.reload(), 500); }
    catch (e) { toast(e.message, { type: 'error' }); }
  }
  const offerUndo = (id, summary) => toast(summary, { type: 'success', action: { label: 'Undo', run: () => undo(id) } });
  // Every saved change comes back with its history number: offer Undo right away.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const r = await nativeFetch(...args);
    const id = r.headers.get('X-History-Id');
    const url = String(args[0] && args[0].url || args[0]);
    if (id && !/\/undo$/.test(url)) offerUndo(id, decodeURIComponent(r.headers.get('X-History-Summary') || 'Saved'));
    if (r.status === 401 && !url.includes('/override/')) toast('You were logged out. Please log in again.', { type: 'error', action: { label: 'Log in', run: () => { location.href = '/auth/login'; } } });
    return r;
  };

  // ---- sold / died
  function openStatus({ type, id, name, status = 'sold', values = {}, suggestedName }) {
    const today = todayISO();
    const field = (label, input, hint) => el('label', { class: 'ft-field' }, el('span', { text: label }), input, hint ? el('small', { text: hint }) : null);
    const date = el('input', { type: 'date', max: today, required: true, value: values.date || (values.confirming ? '' : today) });
    const price = el('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal', value: values.price ?? '' });
    const buyer = el('input', { type: 'text', maxlength: 200, value: values.buyer || '' });
    const notes = el('textarea', { rows: 3, maxlength: 2000 }); notes.value = values.notes || '';
    const rename = suggestedName && suggestedName !== name ? el('input', { type: 'text', maxlength: 120, value: suggestedName }) : null;
    const err = el('div', { class: 'ft-error', role: 'alert' });
    const saleOnly = el('div', { class: 'ft-row' }, field('Price (MAD)', price, 'Optional'), field('Buyer', buyer, 'Optional'));
    const save = el('button', { type: 'submit', class: 'btn primary' });
    const title = el('h3');
    const dateLabel = field('', date);
    let current = status;
    const tabs = ['sold', 'died'].map(s => el('button', { type: 'button', text: s === 'sold' ? 'Sold' : 'Died', onclick: () => set(s) }));
    function set(s) {
      current = s; const sold = s === 'sold';
      tabs[0].classList.toggle('active', sold); tabs[1].classList.toggle('active', !sold);
      title.textContent = `${name}: ${sold ? 'sale details' : 'record of death'}`;
      dateLabel.firstChild.textContent = sold ? 'Sale date (required)' : 'Date of death (required)';
      saleOnly.style.display = sold ? '' : 'none';
      save.textContent = sold ? 'Save as sold' : 'Save as died';
    }
    const form = el('form', { novalidate: true, onsubmit: async e => {
      e.preventDefault(); err.textContent = '';
      if (!date.value) { err.textContent = 'Please choose a date.'; date.focus(); return; }
      save.disabled = true;
      try {
        await post(`/herd/${type}/${id}/status`, { status: current, date: date.value, price: price.value, buyer: buyer.value, notes: notes.value, name: rename ? rename.value : undefined });
        m.close(); setTimeout(() => location.reload(), 500);
      } catch (x) { err.textContent = x.message; save.disabled = false; }
    } },
      title, el('div', { class: 'ft-seg' }, tabs), dateLabel, saleOnly,
      rename ? field('Name', rename, `Now "${name}". Change it here if you like.`) : null,
      field('Notes', notes, 'Optional'), err,
      el('p', { class: 'ft-hint', text: 'The animal leaves the active herd and its alerts stop. Its history and family tree stay.' }),
      el('div', { class: 'ft-modal-actions' }, el('button', { type: 'button', class: 'btn muted', text: 'Cancel', onclick: () => m.close() }), save));
    set(status);
    const m = openModal(form); date.focus();
  }
  async function bringBack(type, id, name) {
    if (!(await confirmBox(`${name} will be back in the active herd and the sale or death details will be removed. You can undo this.`, { title: `Bring ${name} back?`, ok: 'Bring back' }))) return;
    try { await post(`/herd/${type}/${id}/status`, { status: 'active' }); setTimeout(() => location.reload(), 500); }
    catch (e) { toast(e.message, { type: 'error' }); }
  }

  window.fmtDay = fmtDay;
  window.FT = { el, esc, fmtDay, todayISO, toast, openModal, confirm: confirmBox, post, undo, offerUndo, openStatus, bringBack };

  document.addEventListener('DOMContentLoaded', () => {
    // ---- menu
    const side = document.getElementById('sidebar'), ham = document.querySelector('.hamburger'), back = document.getElementById('sidebarBackdrop');
    if (side && ham) {
      // On a computer the menu sits beside the page and the button hides or shows it; on a phone it slides over the page
      const wide = matchMedia('(min-width:1200px)'), root = document.documentElement;
      const dock = () => { const shown = !root.classList.contains('nav-hidden'); side.classList.remove('open'); back && back.classList.remove('open'); side.inert = !shown; ham.setAttribute('aria-expanded', shown); };
      const set = open => { side.classList.toggle('open', open); back && back.classList.toggle('open', open); ham.setAttribute('aria-expanded', open); side.inert = !open; if (open) side.querySelector('.close-sidebar').focus(); };
      const fit = () => wide.matches ? dock() : set(false);
      fit(); wide.addEventListener('change', fit);
      ham.addEventListener('click', () => {
        if (!wide.matches) return set(!side.classList.contains('open'));
        const hidden = root.classList.toggle('nav-hidden'); dock();
        try { localStorage.setItem('navHidden', hidden ? '1' : '0'); } catch { /* private mode */ }
      });
      side.querySelector('.close-sidebar').addEventListener('click', () => { set(false); ham.focus(); });
      back && back.addEventListener('click', () => set(false));
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && side.classList.contains('open')) { set(false); ham.focus(); } });
      side.querySelectorAll('.nav-toggle').forEach(b => b.addEventListener('click', () => b.setAttribute('aria-expanded', b.parentElement.classList.toggle('open'))));
    }
    // ---- buttons described in the HTML
    document.addEventListener('click', e => {
      const b = e.target.closest('[data-herd]'); if (!b) return;
      const d = JSON.parse(b.dataset.herd);
      if (d.action === 'back') bringBack(d.type, d.id, d.name); else openStatus(d);
    });
    document.addEventListener('submit', async e => {
      const f = e.target, msg = f.dataset && f.dataset.confirm; if (!msg || f.dataset.confirmed) return;
      e.preventDefault();
      if (await confirmBox(msg, { ok: f.dataset.confirmOk || 'Confirm', danger: true })) { f.dataset.confirmed = '1'; f.submit(); }
    });
    // ---- last change (after a page reload)
    const last = document.getElementById('ft-last-change');
    if (last) { const c = JSON.parse(last.textContent); if (c) c.canUndo ? offerUndo(c.id, c.summary) : toast(c.summary, { type: 'success' }); }
  });
})();

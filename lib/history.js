// History of every change, with undo.
// Usage in a route:
//   const t = await track(req, [[Cow, { _id: id }]]);   // photograph the records
//   ...change them...
//   await t.save('cow.edit', 'Edited Nina');            // store what changed
const mongoose = require('mongoose');
const { isDeepStrictEqual } = require('util');

const historySchema = new mongoose.Schema({
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    userName: String,
    action: { type: String, required: true },
    summary: { type: String, required: true },
    link: String,
    details: [{ _id: false, field: String, from: String, to: String }],
    changes: { type: Array, default: [] }, // [{ model, id, before, after }]
    canUndo: { type: Boolean, default: true },
    undone: { type: Boolean, default: false },
    undoOf: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true, minimize: false });
historySchema.index({ community: 1, createdAt: -1 });
const History = mongoose.model('History', historySchema);

const plain = v => (v === undefined || v === null || v === '' ? null : JSON.parse(JSON.stringify(v)));
const same = (a, b) => isDeepStrictEqual(plain(a), plain(b));
const IGNORED = new Set(['_id', '__v', 'createdAt', 'updatedAt']);
const changedKeys = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter(k => !IGNORED.has(k) && !same(a[k], b[k]));

const LABELS = {
    cowNumber: 'Number', bullNumber: 'Number', cowName: 'Name', bullName: 'Name', calfName: 'Name', race: 'Breed', calfBreed: 'Breed',
    dob: 'Date of birth', birthDate: 'Date of birth', lastCalving: 'Last calving', notes: 'Notes', gender: 'Gender', status: 'Status',
    motherCowNumber: 'Mother #', motherCowName: 'Mother', motherCowBreed: 'Mother breed', sireBullNumber: 'Sire #', sireBullName: 'Sire', sireBullBreed: 'Sire breed',
    herdStatus: 'Herd status', needsReview: 'Needs review', saleDate: 'Sale date', salePrice: 'Price (MAD)', saleBuyer: 'Buyer', saleNotes: 'Sale notes',
    deathDate: 'Date of death', deathNotes: 'Death notes', profileImageUrl: 'Photo', isInsemination: 'Insemination bull', confirmedPregnant: 'Pregnant', failed: 'Failed',
    graduated: 'Grown up', undone: 'Undone', date: 'Date', values: 'Personal alerts',
};
function show(v) {
    if (v === undefined || v === null || v === '') return '—';
    if (v instanceof Date) return v.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(', ').slice(0, 200) || '—';
    return String(v).slice(0, 200);
}
const HIDDEN = new Set(['community', 'graduatedAt', 'adultType', 'adultId']);
function describe(changes) {
    const out = [];
    for (const c of changes) {
        if (!c.before || !c.after || c.model === 'Audit') continue;
        for (const k of changedKeys(c.before, c.after)) {
            if (HIDDEN.has(k)) continue;
            out.push({ field: LABELS[k] || k, from: k === 'profileImageUrl' ? (c.before[k] ? 'old photo' : '—') : show(c.before[k]), to: k === 'profileImageUrl' ? 'new photo' : show(c.after[k]) });
        }
    }
    return out.slice(0, 40);
}

async function photograph(watch) {
    const map = new Map();
    const lists = await Promise.all(watch.map(([Model, filter]) => Model.find(filter).lean()));
    lists.forEach((docs, i) => { const model = watch[i][0].modelName; docs.forEach(d => map.set(`${model}:${d._id}`, { model, id: d._id, doc: d })); });
    return map;
}

async function track(req, watch) {
    const before = await photograph(watch);
    return {
        async save(action, summary, { link, undoOf = null, community } = {}) {
            try {
                const after = await photograph(watch);
                const changes = [];
                for (const key of new Set([...before.keys(), ...after.keys()])) {
                    const b = before.get(key), a = after.get(key);
                    if (b && a && !changedKeys(b.doc, a.doc).length) continue;
                    changes.push({ model: (a || b).model, id: (a || b).id, before: b ? b.doc : null, after: a ? a.doc : null });
                }
                if (!changes.length) return null;
                const first = changes[0].after || changes[0].before;
                const entry = {
                    community: community || req.communityId || first.community || null,
                    user: req.user && req.user._id,
                    userName: req.user ? `${req.user.firstName} ${req.user.lastName}` : 'System',
                    action, summary, link, undoOf, details: describe(changes), changes,
                };
                let saved;
                try { saved = await History.create(entry); }
                catch (e) { // too large for one record (very big import): keep the line, without undo
                    console.error('History entry saved without undo:', e.message);
                    saved = await History.create({ ...entry, changes: [], canUndo: false });
                }
                if (req.session) req.session.lastChange = { id: String(saved._id), summary, at: Date.now(), canUndo: saved.canUndo };
                if (req.res && !req.res.headersSent && saved.canUndo) {
                    req.res.set('X-History-Id', String(saved._id));
                    req.res.set('X-History-Summary', encodeURIComponent(summary));
                }
                return saved;
            } catch (e) { console.error('History error:', e); return null; } // never block the change itself
        },
    };
}

class UndoError extends Error {}

async function undo(req, entry) {
    if (entry.undone) throw new UndoError('This change was already undone.');
    if (!entry.canUndo || !entry.changes.length) throw new UndoError('This change cannot be undone automatically.');
    const plan = [];
    const ids = new Set(entry.changes.map(c => String(c.id)));
    for (const c of [...entry.changes].reverse()) {
        const Model = mongoose.model(c.model);
        const cur = await Model.findById(c.id).lean();
        const newer = new UndoError('Something changed on this record afterwards. Undo the newer change first (see History).');
        if (!c.before) { // it was created
            if (!cur) continue;
            if (changedKeys(c.after, cur).length) throw newer;
            if (c.model === 'Cow') {
                const later = (await mongoose.model('Insemination').find({ cowId: c.id }).select('_id').lean()).filter(x => !ids.has(String(x._id)));
                if (later.length) throw newer;
            }
            plan.push(() => Model.collection.deleteOne({ _id: cur._id }));
        } else if (!c.after) { // it was deleted
            if (cur) throw newer;
            plan.push(() => Model.collection.insertOne(c.before));
        } else {
            if (!cur) throw newer;
            const keys = changedKeys(c.before, c.after);
            if (keys.some(k => !same(cur[k], c.after[k]))) throw newer;
            const $set = {}, $unset = {};
            keys.forEach(k => { if (c.before[k] === undefined) $unset[k] = ''; else $set[k] = c.before[k]; });
            const update = {};
            if (Object.keys($set).length) update.$set = $set;
            if (Object.keys($unset).length) update.$unset = $unset;
            plan.push(() => Model.collection.updateOne({ _id: cur._id }, update));
        }
    }
    const byModel = {};
    entry.changes.forEach(c => { (byModel[c.model] = byModel[c.model] || []).push(c.id); });
    const t = await track(req, Object.entries(byModel).map(([m, list]) => [mongoose.model(m), { _id: { $in: list } }]));
    for (const step of plan) await step();
    await History.updateOne({ _id: entry._id }, { undone: true });
    if (entry.undoOf) await History.updateOne({ _id: entry.undoOf }, { undone: false });
    const summary = entry.undoOf ? `Redid: ${entry.summary.replace(/^Undid: /, '')}` : `Undid: ${entry.summary.replace(/^Redid: /, '')}`;
    return t.save('undo', summary, { link: entry.link, undoOf: entry._id, community: entry.community });
}

module.exports = { History, track, undo, UndoError };

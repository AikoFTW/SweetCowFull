// Sold & died animals, the "needs review" list, and the farm's history with undo.
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { getCommunityFilter, isAdmin, canManage } = require('../middleware/auth');
const { inHerd, isInHerd, nameField, nameOf, markedAs, cleanName } = require('../lib/herd');
const { History, track, undo, UndoError } = require('../lib/history');

const Models = () => ({ cow: mongoose.model('Cow'), bull: mongoose.model('Bull'), calf: mongoose.model('Calf') });
const day = v => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return null; const d = new Date(v); return isNaN(d) ? null : d; };
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const born = a => a.dob || a.birthDate || null;

// Animals still in the herd whose name or notes say "sold" or "dead"
async function findMarked(filter) {
    const out = [];
    for (const [type, Model] of Object.entries(Models())) {
        const list = await Model.find({ ...filter, ...inHerd, ...(type === 'calf' ? { graduated: { $ne: true } } : {}) }).lean();
        for (const a of list) { const m = markedAs(type, a); if (m) out.push({ type, a, ...m }); }
    }
    return out;
}

router.get('/sold-animals', async (req, res) => {
    try {
        const filter = getCommunityFilter(req);
        const gone = [];
        for (const [type, Model] of Object.entries(Models())) {
            const or = [{ herdStatus: { $in: ['sold', 'died'] } }];
            if (type === 'calf') or.push({ status: { $in: ['died', 'miscarriage'] }, graduated: { $ne: true } });
            (await Model.find({ ...filter, $or: or }).lean()).forEach(a => gone.push({ type, a, status: a.herdStatus === 'sold' ? 'sold' : 'died' }));
        }
        const newest = k => (x, y) => new Date(y.a[k] || y.a.birthDate || 0) - new Date(x.a[k] || x.a.birthDate || 0);
        const sold = gone.filter(x => x.status === 'sold' && !x.a.needsReview).sort(newest('saleDate'));
        const died = gone.filter(x => x.status === 'died' && !x.a.needsReview).sort(newest('deathDate'));
        const review = gone.filter(x => x.a.needsReview);
        const marked = canManage(req) ? await findMarked(filter) : [];
        const year = new Date().getFullYear();
        const sum = list => list.reduce((s, x) => s + (x.a.salePrice || 0), 0);
        const thisYear = sold.filter(x => x.a.saleDate && new Date(x.a.saleDate).getFullYear() === year);
        res.render('sold-animals', {
            title: 'Sold & Died', sold, died, review, marked, nameOf, cleanName, nameField,
            tab: ['sold', 'died', 'review'].includes(req.query.tab) ? req.query.tab : (review.length || marked.length ? 'review' : 'sold'),
            totals: { count: sold.length, money: sum(sold), year, yearCount: thisYear.length, yearMoney: sum(thisYear), unpriced: sold.filter(x => x.a.salePrice == null).length },
        });
    } catch (err) { console.error('Sold animals error:', err); res.status(500).send('Internal Server Error'); }
});

// Step 1 of the review: move the chosen marked animals out of the herd. Names, notes and dates are left as they are.
router.post('/herd/review/move', isAdmin, async (req, res) => {
    try {
        const filter = getCommunityFilter(req);
        const wanted = new Set((Array.isArray(req.body.items) ? req.body.items : []).map(x => `${x.type}:${x.id}`));
        const chosen = (await findMarked(filter)).filter(m => wanted.has(`${m.type}:${m.a._id}`));
        if (!chosen.length) return res.status(400).json({ error: 'Choose at least one animal.' });
        const M = Models();
        const t = await track(req, Object.keys(M).map(type => [M[type], { ...filter, _id: { $in: chosen.filter(c => c.type === type).map(c => c.a._id) } }]));
        for (const c of chosen) await M[c.type].updateOne({ _id: c.a._id, ...filter }, { herdStatus: c.status, needsReview: true });
        await t.save('herd.review', `Moved ${chosen.map(c => nameOf(c.type, c.a)).join(', ')} to Needs review`.slice(0, 300), { link: '/sold-animals?tab=review' });
        res.json({ moved: chosen.length });
    } catch (err) { console.error('Review move error:', err); res.status(500).json({ error: 'Could not move the animals.' }); }
});

// Mark as sold / died, correct the details, or bring back into the herd
router.post('/herd/:type/:id/status', async (req, res) => {
    try {
        const { type, id } = req.params;
        const Model = Models()[type];
        if (!Model || !mongoose.isValidObjectId(id)) return res.status(400).json({ error: 'Unknown animal.' });
        const filter = { _id: id, ...getCommunityFilter(req) };
        const a = await Model.findOne(filter).lean();
        if (!a) return res.status(404).json({ error: 'Animal not found.' });
        if (type === 'calf' && a.graduated) return res.status(409).json({ error: 'This calf has grown up. Open its cow or bull record instead.' });
        const { status } = req.body;
        const set = {}, unset = {};
        const clear = (...keys) => keys.forEach(k => { unset[k] = ''; });
        let summary;
        const wasLost = type === 'calf' && ['died', 'miscarriage'].includes(a.status);

        if (status === 'active') {
            set.herdStatus = 'active';
            clear('needsReview', 'saleDate', 'salePrice', 'saleBuyer', 'saleNotes', 'deathDate', 'deathNotes');
            if (wasLost) set.status = 'alive';
            summary = `Brought ${nameOf(type, a)} back into the herd`;
        } else if (status === 'sold' || status === 'died') {
            const date = day(req.body.date);
            if (!date) return res.status(400).json({ error: `Choose the date ${nameOf(type, a)} ${status === 'sold' ? 'was sold' : 'died'}.` });
            if (date > new Date(Date.now() + 864e5)) return res.status(400).json({ error: 'The date cannot be in the future.' });
            if (born(a) && date < new Date(new Date(born(a)).toISOString().slice(0, 10))) return res.status(400).json({ error: 'The date is before this animal was born.' });
            const name = text(req.body.name, 120);
            if (name && name !== (a[nameField[type]] || '')) set[nameField[type]] = name;
            set.herdStatus = status;
            clear('needsReview');
            const notes = text(req.body.notes, 2000);
            if (status === 'sold') {
                const raw = text(req.body.price, 20).replace(/[\s,]/g, '');
                if (raw && !(Number(raw) >= 0)) return res.status(400).json({ error: 'The price must be a number.' });
                set.saleDate = date;
                if (raw) set.salePrice = Number(raw); else clear('salePrice');
                const buyer = text(req.body.buyer, 200);
                if (buyer) set.saleBuyer = buyer; else clear('saleBuyer');
                if (notes) set.saleNotes = notes; else clear('saleNotes');
                clear('deathDate', 'deathNotes');
                if (wasLost) set.status = 'alive';
            } else {
                set.deathDate = date;
                if (notes) set.deathNotes = notes; else clear('deathNotes');
                if (type === 'calf' && !wasLost) set.status = 'died';
                clear('saleDate', 'salePrice', 'saleBuyer', 'saleNotes');
            }
            const shown = set[nameField[type]] || nameOf(type, a);
            summary = !isInHerd(a) && !a.needsReview && a.herdStatus === status ? `Corrected the ${status === 'sold' ? 'sale' : 'death'} details of ${shown}`
                : `Marked ${shown} as ${status}`;
        } else return res.status(400).json({ error: 'Unknown status.' });

        const t = await track(req, [[Model, filter]]);
        const updated = await Model.findOneAndUpdate(filter, { $set: set, $unset: unset }, { returnDocument: 'after', runValidators: true }).lean();
        await t.save(`herd.${status}`, summary, { link: `/profile/${type}/${id}` });
        res.json({ ok: true, item: updated });
    } catch (err) { console.error('Herd status error:', err); res.status(500).json({ error: 'Could not save. Please try again.' }); }
});

const PAGE = 50;
router.get('/history', async (req, res) => {
    try {
        const filter = getCommunityFilter(req);
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const [entries, total] = await Promise.all([
            History.find(filter).select('-changes').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * PAGE).limit(PAGE).lean(),
            History.countDocuments(filter),
        ]);
        // Entries from before this history existed (they were only visible on each cow's page)
        let older = [];
        if (page * PAGE >= total) {
            const first = await History.findOne(filter).sort({ createdAt: 1 }).select('createdAt').lean();
            older = await mongoose.model('Audit').find({ ...filter, ...(first ? { createdAt: { $lt: first.createdAt } } : {}) }).sort({ createdAt: -1 }).limit(200).lean();
            const cows = await mongoose.model('Cow').find({ ...filter, _id: { $in: older.map(o => o.cowId).filter(Boolean) } }).select('cowName cowNumber').lean();
            const names = new Map(cows.map(c => [String(c._id), nameOf('cow', c)]));
            older = older.map(o => ({ at: o.createdAt || o.at, action: o.action, cowId: o.cowId, name: names.get(String(o.cowId)) }));
        }
        const mayUndo = e => e.canUndo && !e.undone && (canManage(req) || String(e.user) === String(req.user._id));
        res.render('history', { title: 'History', entries: entries.map(e => ({ ...e, mayUndo: mayUndo(e) })), older, page, pages: Math.max(1, Math.ceil(total / PAGE)) });
    } catch (err) { console.error('History page error:', err); res.status(500).send('Internal Server Error'); }
});

router.post('/history/:id/undo', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Unknown change.' });
        const entry = await History.findOne({ _id: req.params.id, ...getCommunityFilter(req) }).lean();
        if (!entry) return res.status(404).json({ error: 'Change not found.' });
        if (!canManage(req) && String(entry.user) !== String(req.user._id)) return res.status(403).json({ error: 'Only a farm admin can undo someone else\'s change.' });
        const done = await undo(req, entry);
        res.json({ ok: true, summary: done ? done.summary : 'Undone' });
    } catch (err) {
        if (err instanceof UndoError) return res.status(409).json({ error: err.message });
        console.error('Undo error:', err); res.status(500).json({ error: 'Could not undo this change.' });
    }
});

module.exports = router;

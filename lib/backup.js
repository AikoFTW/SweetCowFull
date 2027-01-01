// Farm backups: export, preview and import. Everything goes through here.
// The fields come from the database models, so new fields are included automatically.
const mongoose = require('mongoose');
const cattleSettings = require('./settings');
const { nameOf } = require('./herd');
const { track } = require('./history');

const TYPES = { cows: 'cow', bulls: 'bull', calves: 'calf' };
const MODEL = { cow: 'Cow', bull: 'Bull', calf: 'Calf' };
const NAME = { cow: ['cowNumber', 'cowName'], bull: ['bullNumber', 'bullName'], calf: [null, 'calfName'] };
const M = n => mongoose.model(n);
const SKIP = new Set(['_id', '__v', 'community', 'createdAt', 'updatedAt']);
const fieldsOf = Model => Object.keys(Model.schema.paths).filter(k => !SKIP.has(k));
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined && o[k] !== null).map(k => [k, o[k]]));
const norm = v => String(v ?? '').trim().toLowerCase();
const isId = v => /^[a-f0-9]{24}$/i.test(String(v || ''));
const day = d => { const x = new Date(d); return d && !isNaN(x) ? x.toISOString().slice(0, 10) : ''; };
const group = (list, key) => { const m = new Map(); list.forEach(x => { const k = String(x[key]); m.set(k, [...(m.get(k) || []), x]); }); return m; };

// ---------- export
async function exportFarm(community, type) {
    const farm = { community };
    const out = { version: '1.1', exportedAt: new Date().toISOString(), exportType: type, communityName: (await M('Community').findById(community).select('name').lean())?.name || 'Farm' };
    if (type === 'all' || type === 'settings') out.settings = cattleSettings.farmValues(await M('Settings').findOne(farm).lean());
    for (const [plural, one] of Object.entries(TYPES)) {
        if (type !== 'all' && type !== plural) continue;
        const Model = M(MODEL[one]), animals = await Model.find(farm).lean(), ids = animals.map(a => a._id);
        const tasks = group(await M('Confirmation').find({ entityType: one, entityId: { $in: ids } }).lean(), 'entityId');
        const [ins, log] = one === 'cow' ? (await Promise.all([M('Insemination').find({ cowId: { $in: ids } }).lean(), M('Audit').find({ cowId: { $in: ids } }).lean()])).map(l => group(l, 'cowId')) : [];
        const list = (map, Mod, a, skip) => (map.get(String(a._id)) || []).map(x => ({ id: String(x._id), ...pick(x, [...fieldsOf(Mod), 'createdAt'].filter(k => !skip.includes(k))) }));
        out[plural] = animals.map(a => ({
            id: String(a._id), ...pick(a, fieldsOf(Model)),
            ...(one === 'cow' ? { inseminations: list(ins, M('Insemination'), a, ['cowId']), history: list(log, M('Audit'), a, ['cowId']) } : {}),
            confirmations: list(tasks, M('Confirmation'), a, ['entityId', 'entityType']),
        }));
    }
    return out;
}

// ---------- read a file and decide what each line is, without changing anything
class BadFile extends Error {}
const child = (rec, ...names) => names.map(n => rec[n]).find(Array.isArray); // older files used other names

async function plan(data, community) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.version) throw new BadFile('This is not a Ferma Tech backup file.');
    const farm = { community }, problems = [], items = {};
    if (!data.settings && !Object.keys(TYPES).some(k => Array.isArray(data[k]))) throw new BadFile('This file has no animals and no settings in it.');
    // Oldest files kept inseminations in one separate list
    if (Array.isArray(data.inseminations) && Array.isArray(data.cows)) {
        const byCow = group(data.inseminations.filter(Boolean), 'cowId');
        data.cows.forEach(c => { if (c && !child(c, 'inseminations', '_inseminations') && byCow.has(String(c._id))) c.inseminations = byCow.get(String(c._id)); });
    }
    for (const [plural, one] of Object.entries(TYPES)) {
        items[plural] = [];
        if (!Array.isArray(data[plural])) continue;
        const Model = M(MODEL[one]), fields = fieldsOf(Model), [numKey, nameKey] = NAME[one];
        const existing = await Model.find(farm).lean(), used = new Set();
        data[plural].forEach((rec, index) => {
            const label = rec && typeof rec === 'object' ? String(rec[nameKey] || (numKey && rec[numKey]) || `${one} ${index + 1}`) : `${one} ${index + 1}`;
            const bad = reason => problems.push({ type: one, label, reason });
            if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return bad('not readable');
            const values = pick(rec, fields);
            if (one === 'calf') { if (typeof values.gender === 'string') values.gender = values.gender.toLowerCase(); if (!isId(values.adultId)) delete values.adultId; }
            const err = new Model({ ...values, community }).validateSync();
            if (err) return bad(Object.values(err.errors).map(e => (e.kind === 'required' ? `${e.path} is missing` : `${e.path} is not valid`)).join(', '));
            const kids = { inseminations: one === 'cow' ? child(rec, 'inseminations', '_inseminations') : null, history: one === 'cow' ? child(rec, 'history', '_audits') : null, confirmations: child(rec, 'confirmations', '_confirmations') };
            for (const [k, name, need] of [['inseminations', 'Insemination', { cowId: new mongoose.Types.ObjectId() }], ['history', 'Audit', {}], ['confirmations', 'Confirmation', { entityType: one, entityId: new mongoose.Types.ObjectId() }]]) {
                if (!kids[k]) continue;
                const good = kids[k].filter(x => x && typeof x === 'object' && !new (M(name))({ ...pick(x, fieldsOf(M(name)).filter(f => !['cowId', 'inseminationId'].includes(f))), ...need, community }).validateSync());
                if (good.length < kids[k].length) problems.push({ type: one, label, reason: `${kids[k].length - good.length} of its ${k} could not be read and will be left out`, partly: true });
                kids[k] = good;
            }
            items[plural].push({ index, label, values, kids, fileId: isId(rec.id || rec._id) ? String(rec.id || rec._id) : null, match: null, by: null });
        });
        // The same animal? By record, then number, then name. Each animal is matched once.
        const pass = (by, keyA, keyB) => {
            const free = new Map(); existing.forEach(e => { const k = keyB(e); if (k && !used.has(String(e._id))) free.set(k, [...(free.get(k) || []), e]); });
            items[plural].forEach(it => { if (it.match) return; const hit = (free.get(keyA(it)) || []).find(e => !used.has(String(e._id))); if (hit) { it.match = hit; it.by = by; used.add(String(hit._id)); } });
        };
        pass('record', it => it.fileId, e => String(e._id));
        if (numKey) pass('number', it => norm(it.values[numKey]), e => norm(e[numKey]));
        if (one === 'calf') pass('name and birth date', it => `${norm(it.values.calfName)}|${day(it.values.birthDate)}`, e => `${norm(e.calfName)}|${day(e.birthDate)}`);
        else pass('name', it => norm(it.values[nameKey]), e => norm(e[nameKey]));
    }
    let settings = null;
    if (data.settings && typeof data.settings === 'object') {
        const { set, errors } = cattleSettings.parse(cattleSettings.farmValues(data.settings));
        errors.forEach(reason => problems.push({ type: 'settings', label: 'Settings', reason, partly: true }));
        if (Object.keys(set).length) settings = set;
    }
    return { items, problems, settings };
}

const brief = (one, a) => ({ name: nameOf(one, a), number: a.cowNumber || a.bullNumber || '', race: a.race || a.calfBreed || '', born: a.dob || a.birthDate || null, gender: a.gender || '', herdStatus: a.herdStatus || '' });
async function preview(data, community) {
    const p = await plan(data, community), out = { problems: p.problems, settings: p.settings, hasSettings: false };
    if (p.settings) out.hasSettings = Object.keys(cattleSettings.farmValues(await M('Settings').findOne({ community }).lean())).length > 0;
    for (const [plural, one] of Object.entries(TYPES)) out[plural] = {
        new: p.items[plural].filter(i => !i.match).map(i => ({ index: i.index, name: i.label })),
        duplicates: p.items[plural].filter(i => i.match).map(i => ({ index: i.index, matchedBy: i.by, incoming: brief(one, i.values), existing: brief(one, i.match) })),
    };
    return out;
}

// ---------- import. decisions: { mode: 'overwrite-all'|'keep-all'|'selective', settings: 'replace'|'skip', cows: { [index in file]: 'replace'|'skip' }, ... }
async function run(req, data, decisions, community) {
    const farm = { community }, p = await plan(data, community);
    const results = { settings: false, problems: p.problems };
    const t = await track(req, ['Settings', 'Cow', 'Bull', 'Calf', 'Insemination', 'Audit', 'Confirmation'].map(n => [M(n), farm]));
    const idMap = new Map(), written = [];
    try {
        if (p.settings && (decisions.settings === 'replace' || (!decisions.settings && decisions.mode === 'overwrite-all'))) {
            const unset = Object.fromEntries([...cattleSettings.FIELDS.map(f => f.key), 'weaningDays'].filter(k => p.settings[k] === undefined).map(k => [k, '']));
            await M('Settings').findOneAndUpdate(farm, { $set: p.settings, $unset: unset }, { upsert: true });
            results.settings = true;
        }
        for (const [plural, one] of Object.entries(TYPES)) {
            const Model = M(MODEL[one]), fields = fieldsOf(Model), r = results[plural] = { created: 0, updated: 0, skipped: 0 };
            for (const it of p.items[plural]) {
                const replace = decisions.mode === 'overwrite-all' || (decisions.mode === 'selective' && decisions[plural]?.[it.index] === 'replace');
                if (it.match && !replace) { if (it.fileId) idMap.set(it.fileId, it.match._id); r.skipped++; continue; }
                let id;
                if (it.match) { // becomes exactly what the file says
                    id = it.match._id;
                    const set = pick(it.values, fields), unset = Object.fromEntries(fields.filter(k => set[k] === undefined).map(k => [k, '']));
                    await Model.updateOne({ _id: id, ...farm }, { $set: set, $unset: unset }, { runValidators: true });
                    r.updated++;
                } else { // keep the old record id when it is free, so links to a deleted animal work again
                    id = it.fileId && !(await Model.exists({ _id: it.fileId })) ? new mongoose.Types.ObjectId(it.fileId) : new mongoose.Types.ObjectId();
                    await Model.create({ ...it.values, _id: id, community });
                    r.created++;
                }
                if (it.fileId) idMap.set(it.fileId, id);
                written.push({ one, id, values: it.values });
                const insemIds = new Map();
                const put = async (name, filter, list, extra, map) => {
                    if (!list) return;
                    const Mod = M(name); await Mod.deleteMany({ ...filter, ...farm });
                    if (list.length) await Mod.insertMany(list.map(x => { const _id = new mongoose.Types.ObjectId(); if (map) map.set(String(x.id || x._id), _id); return { ...pick(x, [...fieldsOf(Mod), 'createdAt']), ...extra(x), _id, community }; }));
                };
                await put('Insemination', { cowId: id }, it.kids.inseminations, () => ({ cowId: id }), insemIds);
                await put('Audit', { cowId: id }, it.kids.history, x => { const when = x.at || x.createdAt; return { cowId: id, inseminationId: insemIds.get(String(x.inseminationId)), ...(when ? { at: when, createdAt: x.createdAt || when } : {}) }; });
                await put('Confirmation', { entityType: one, entityId: id }, it.kids.confirmations, () => ({ entityType: one, entityId: id }));
            }
        }
        // Grown-up calves: link to their cow or bull again (older files did not keep the link)
        const adults = { cow: await M('Cow').find(farm).lean(), bull: await M('Bull').find(farm).lean() };
        for (const w of written.filter(x => x.one === 'calf' && x.values.graduated)) {
            const all = [...adults.cow, ...adults.bull], old = w.values.adultId && String(w.values.adultId);
            const target = (old && idMap.get(old)) || (old && all.find(a => String(a._id) === old)?._id);
            const same = (adults[w.values.adultType] || all).filter(a => day(a.dob) && day(a.dob) === day(w.values.birthDate) && [a.cowNumber, a.bullNumber, a.cowName, a.bullName].some(v => norm(v) && norm(v) === norm(w.values.calfName)));
            const adultId = target || (same.length === 1 ? same[0]._id : null);
            if (String(adultId || '') !== String(old || '')) await M('Calf').updateOne({ _id: w.id }, { $set: { adultId } });
        }
    } catch (e) {
        await t.save('import', 'An import stopped before the end (undo removes what it changed)', { link: '/community/data' });
        throw e;
    }
    const total = k => Object.keys(TYPES).reduce((s, x) => s + results[x][k], 0);
    await t.save('import', `Imported a backup: ${total('created')} added, ${total('updated')} replaced${results.settings ? ', settings replaced' : ''}`, { link: '/community/data' });
    return results;
}

async function download(req, res) {
    try {
        const { type } = req.params;
        if (!req.communityId) return res.status(400).json({ error: 'Choose a farm first.' });
        if (!EXPORTS.includes(type)) return res.status(404).json({ error: 'Unknown export.' });
        const data = await exportFarm(req.communityId, type);
        const name = data.communityName.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'farm';
        res.setHeader('Content-Disposition', `attachment; filename="${name}_${type}_${data.exportedAt.slice(0, 10)}.json"`);
        res.type('json').send(JSON.stringify(data, null, 1));
    } catch (error) { console.error('Export error:', error); res.status(500).json({ error: 'The export failed. Please try again.' }); }
}
const EXPORTS = ['all', 'settings', ...Object.keys(TYPES)];

module.exports = { exportFarm, download, preview, run, BadFile };

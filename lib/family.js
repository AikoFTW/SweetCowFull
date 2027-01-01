// Family tree of one animal: every generation up and down, plus brothers, aunts, cousins...
// Reads the farm once and links parents and children in memory.
const { nameOf } = require('./herd');

const FIELDS = 'cowName cowNumber bullName bullNumber calfName calfBreed race dob birthDate gender status herdStatus isInsemination graduated adultId motherCowNumber motherCowName motherCowBreed sireBullNumber sireBullName sireBullBreed';
const norm = v => String(v ?? '').trim().toLowerCase();
// "SOLD - Azaza" and "Azaza" are the same animal: people write the status in front of the name
const plain = v => norm(v).replace(/^(sold|dead|died|vendue?|morte?)\b[\s:_-]*/, '') || norm(v);
const day = d => (d ? new Date(d).toISOString().slice(0, 10) : '');

async function buildFamily({ Cow, Bull, Calf }, filter, type, id) {
    const [cows, bulls, calves] = await Promise.all([Cow, Bull, Calf].map(M => M.find(filter).select(FIELDS).lean()));
    const nodes = new Map(), alias = new Map(); // alias: calf id -> id of its grown-up record
    const index = { cow: { num: new Map(), name: new Map() }, bull: { num: new Map(), name: new Map() } };
    const put = (map, key, val) => { if (key) map.set(key, [...(map.get(key) || []), val]); };
    const add = (t, d) => {
        const number = d.cowNumber || d.bullNumber || '';
        nodes.set(String(d._id), {
            _id: String(d._id), type: t, label: nameOf(t, d), number, race: d.race || d.calfBreed || '', dob: d.dob || d.birthDate || null,
            sex: t === 'cow' ? 'f' : t === 'bull' ? 'm' : d.gender === 'female' ? 'f' : d.gender === 'male' ? 'm' : '', isInsemination: !!d.isInsemination, left: d.herdStatus === 'sold' ? 'sold' : (d.herdStatus === 'died' || ['died', 'miscarriage'].includes(d.status)) ? 'died' : null, doc: d,
        });
        if (index[t]) { put(index[t].num, norm(number), String(d._id)); put(index[t].name, plain(d[`${t}Name`]), String(d._id)); }
    };
    cows.forEach(d => add('cow', d)); bulls.forEach(d => add('bull', d));
    for (const c of calves) {
        // A grown-up calf and its cow/bull are one animal: show it once. If the linked record was
        // deleted and typed in again, recognise it by its number and birth date.
        if (c.graduated) {
            let adult = c.adultId && nodes.has(String(c.adultId)) ? String(c.adultId) : null;
            if (!adult) adult = [...cows, ...bulls].filter(a => norm(a.cowNumber || a.bullNumber) === norm(c.calfName) && day(a.dob) && day(a.dob) === day(c.birthDate)).map(a => String(a._id))[0];
            if (adult) { alias.set(String(c._id), adult); const a = nodes.get(adult); a.also = c; continue; }
        }
        add('calf', c);
    }
    const self = alias.get(String(id)) || String(id);
    if (!nodes.has(self) || (type !== nodes.get(self).type && !alias.has(String(id)))) return null;

    // Who is the parent written on this record? By number first, then by name if only one animal has it.
    const parentOf = (child, t) => {
        for (const d of [child.doc, child.also].filter(Boolean)) {
            const number = t === 'cow' ? d.motherCowNumber : d.sireBullNumber, name = t === 'cow' ? d.motherCowName : d.sireBullName;
            if (!norm(number) && !norm(name)) continue;
            const others = list => (list || []).filter(x => x !== child._id);
            const byNum = others(index[t].num.get(norm(number))), byName = others(index[t].name.get(plain(name)));
            if (norm(number) && byNum.length) return byNum.find(x => byName.includes(x)) || byNum[0];
            if (byName.length === 1) return byName[0];
            // Written down, but not in the registry: still worth showing
            const key = `not-registered:${t}:${norm(number) || norm(name)}`;
            if (!nodes.has(key)) nodes.set(key, { _id: key, type: t, sex: t === 'cow' ? 'f' : 'm', label: name || number, number: number || '', race: (t === 'cow' ? d.motherCowBreed : d.sireBullBreed) || '', dob: null, missing: true, doc: {} });
            return key;
        }
        return null;
    };
    const parents = new Map(), children = new Map(), edges = [];
    const isAbove = (a, b) => { // is a already an ancestor of b?
        const seen = new Set(), todo = [b];
        while (todo.length) { const x = todo.pop(); if (x === a) return true; if (seen.has(x)) continue; seen.add(x); (parents.get(x) || []).forEach(p => todo.push(p.id)); }
        return false;
    };
    for (const n of [...nodes.values()]) {
        if (n.missing) continue;
        for (const [t, relation] of [['cow', 'mother'], ['bull', 'sire']]) {
            const p = parentOf(n, t);
            if (!p || isAbove(n._id, p)) continue; // a typing mistake must not make an animal its own ancestor
            parents.set(n._id, [...(parents.get(n._id) || []), { id: p, relation }]);
            children.set(p, [...(children.get(p) || []), n._id]);
            edges.push({ from: p, to: n._id, relation });
        }
    }

    // Name every relative in everyday words, and put it in a group for the list above the tree
    const rel = new Map([[self, 'This animal']]), group = new Map([[self, 'self']]), direct = new Set([self]);
    const say = (x, f, m, either) => ({ f, m })[nodes.get(x).sex] || either;
    const name = (x, label, g) => { rel.set(x, label); group.set(x, g); };
    const great = (n, word) => (n > 4 ? `Great ×${n - 2} ${word.toLowerCase()}` : n > 2 ? 'Great-' + 'great-'.repeat(n - 3) + word.toLowerCase() : word);
    const walk = (start, next) => { // [id, depth] nearest first
        const seen = new Map([[start, 0]]); let row = [start];
        for (let d = 1; row.length; d++) { const r = []; row.forEach(x => next(x).forEach(y => { if (!seen.has(y)) { seen.set(y, d); r.push(y); } })); row = r; }
        seen.delete(start); return seen;
    };
    const up = x => (parents.get(x) || []).map(p => p.id), down = x => children.get(x) || [];
    const ancestors = walk(self, up), descendants = walk(self, down);
    for (const [x, d] of ancestors) { name(x, d === 1 ? say(x, 'Mother', 'Father') : great(d, say(x, 'Grandmother', 'Grandfather')), d === 1 ? 'parents' : 'above'); direct.add(x); }
    for (const [x, d] of descendants) { if (!rel.has(x)) name(x, d === 1 ? say(x, 'Daughter', 'Son', 'Child') : great(d, say(x, 'Granddaughter', 'Grandson', 'Grandchild')), d === 1 ? 'children' : 'below'); direct.add(x); }
    const mine = up(self);
    mine.forEach(p => down(p).forEach(s => {
        if (rel.has(s)) return;
        const full = up(s).filter(x => mine.includes(x)).length === 2;
        name(s, full ? say(s, 'Sister', 'Brother', 'Sibling') : say(s, 'Half-sister', 'Half-brother', 'Half-sibling'), 'siblings'); direct.add(s);
    }));
    for (const [a, d] of [...ancestors].sort((x, y) => x[1] - y[1])) for (const [x, k] of walk(a, down)) if (!rel.has(x)) name(x, k === 1 && d >= 2 ? say(x, 'Aunt', 'Uncle', 'Aunt or uncle') : k === 2 && d === 2 ? 'Cousin' : k === 2 && d === 1 ? say(x, 'Niece', 'Nephew', 'Niece or nephew') : 'Relative', 'others');
    // The other parent of anybody shown
    for (const x of [...rel.keys()]) up(x).forEach(p => { if (!rel.has(p)) name(p, down(self).includes(x) ? 'Partner' : 'Other parent', down(self).includes(x) ? 'partners' : 'others'); if (descendants.has(x)) direct.add(p); });

    const out = [...rel].map(([x, relation]) => { const { doc, also, ...n } = nodes.get(x); return { ...n, relation, group: group.get(x), direct: direct.has(x) }; });
    return { self, nodes: out, edges: edges.filter(e => rel.has(e.from) && rel.has(e.to)) };
}

module.exports = { buildFamily };

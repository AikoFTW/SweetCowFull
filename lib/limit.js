// Small in-memory limit on wrong passwords: 10 tries per 15 minutes.
const WINDOW = 15 * 60 * 1000, MAX = 10;
const tries = new Map();
const get = key => { const t = tries.get(key); if (t && t.until < Date.now()) { tries.delete(key); return null; } return t; };
module.exports = {
    blocked: key => { const t = get(key); return !!t && t.count >= MAX; },
    fail(key) {
        const t = get(key) || { count: 0, until: Date.now() + WINDOW };
        t.count++; tries.set(key, t);
        if (tries.size > 5000) for (const [k, v] of tries) if (v.until < Date.now()) tries.delete(k);
    },
    clear: key => tries.delete(key),
};

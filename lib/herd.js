// Who is in the herd, who was sold or died, and how to spot animals that were marked by hand.
const LIFECYCLE_FIELDS = {
    // Missing = in the herd, so existing animals need no change.
    herdStatus: { type: String, enum: ['active', 'sold', 'died'] },
    needsReview: Boolean,
    saleDate: Date,
    salePrice: Number, // MAD
    saleBuyer: String,
    saleNotes: String,
    deathDate: Date,
    deathNotes: String,
};
const LIFECYCLE_KEYS = Object.keys(LIFECYCLE_FIELDS);

const LEFT = ['sold', 'died'];
const LOST_CALF = ['died', 'miscarriage'];
// Mongo filters
const inHerd = { herdStatus: { $nin: LEFT } };
const currentCalf = { ...inHerd, graduated: { $ne: true }, status: { $nin: LOST_CALF } };
// Same rules for documents already loaded
const isInHerd = a => !LEFT.includes(a.herdStatus);
const isCurrentCalf = c => isInHerd(c) && !c.graduated && !LOST_CALF.includes(c.status);

const nameField = { cow: 'cowName', bull: 'bullName', calf: 'calfName' };
const nameOf = (type, a) => (a && (a[nameField[type]] || a.cowNumber || a.bullNumber)) || type[0].toUpperCase() + type.slice(1);

const SOLD_WORDS = /(^|[^\p{L}])(sold|vendue?s?|مباع|مباعة|تباع|تباعت)(?=$|[^\p{L}])/iu;
const DIED_WORDS = /(^|[^\p{L}])(dead|died|deceased|morte?s?|décédée?s?|مات|ماتت|ميت|ميتة)(?=$|[^\p{L}])/iu;

// Did somebody write "sold" or "dead" in the name or the notes?
function markedAs(type, a) {
    const name = a[nameField[type]] || '', notes = a.notes || '';
    for (const [where, text] of [['name', name], ['notes', notes]]) {
        if (SOLD_WORDS.test(text)) return { status: 'sold', where, text };
        if (DIED_WORDS.test(text)) return { status: 'died', where, text };
    }
    return null;
}
// "sold - Nina" -> "Nina". Only a leading/trailing marker is removed; "Sold" alone is kept.
function cleanName(name) {
    const w = '(?:sold|dead|died|vendue?|morte?)';
    const out = String(name || '')
        .replace(new RegExp(`^\\s*${w}\\s*[-–—:_/]+\\s*`, 'i'), '')
        .replace(new RegExp(`\\s*[-–—:_/(]+\\s*${w}\\s*\\)?\\s*$`, 'i'), '')
        .trim();
    return out || String(name || '');
}

module.exports = { LIFECYCLE_FIELDS, LIFECYCLE_KEYS, inHerd, currentCalf, isInHerd, isCurrentCalf, nameField, nameOf, markedAs, cleanName };

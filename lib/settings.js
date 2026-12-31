// One place for every timing/alert setting.
// Order of priority: built-in default -> farm setting -> personal setting (alert lead times only).
// Biology rules (gestation, weaning age...) are shared by the whole farm so that everybody sees the same dates.
const mongoose = require('mongoose');

const FIELDS = [
    { key: 'gestationDays', group: 'Pregnancy & calving', label: 'Gestation (days)', help: 'Confirmed insemination to expected calving.', def: 283, min: 200, max: 320 },
    { key: 'postpartumInseminationStartDays', group: 'Pregnancy & calving', label: 'Wait after calving (days)', help: 'How long after a birth before inseminating again.', def: 60, min: 0, max: 365 },
    { key: 'inseminationIntervalDays', group: 'Pregnancy & calving', label: 'Pregnancy check / retry (days)', help: 'Days after an insemination before it can be confirmed or retried.', def: 90, min: 1, max: 365 },
    { key: 'dryOffAfterSuccessfulInsemDays', group: 'Pregnancy & calving', label: 'Dry-off (days)', help: 'Days after the successful insemination.', def: 220, min: 1, max: 320 },
    { key: 'changeFeedAfterSuccessfulInsemDays', group: 'Pregnancy & calving', label: 'Change feed (days)', help: 'Days after the successful insemination.', def: 260, min: 1, max: 320 },
    { key: 'femaleWeaningDays', group: 'Calves', label: 'Female weaning (days old)', def: 180, min: 1, max: 730 },
    { key: 'maleWeaningDays', group: 'Calves', label: 'Male weaning (days old)', def: 180, min: 1, max: 730 },
    { key: 'femaleMaturityMonths', group: 'Calves', label: 'Female: calf to cow (months)', def: 24, min: 1, max: 60 },
    { key: 'maleMaturityMonths', group: 'Calves', label: 'Male: calf to bull (months)', def: 24, min: 1, max: 60 },
    { key: 'maleSellAgeMonths', group: 'Calves', label: 'Male selling age (months)', help: 'Kept for reference. It does not create alerts yet.', def: 16, min: 1, max: 120 },
    { key: 'calvingAlertBeforeDays', group: 'Alerts (days before)', label: 'Calving', def: 10, min: 0, max: 120, personal: true },
    { key: 'dryOffAlertBeforeDays', group: 'Alerts (days before)', label: 'Dry-off', def: 1, min: 0, max: 120, personal: true },
    { key: 'changeFeedAlertBeforeDays', group: 'Alerts (days before)', label: 'Change feed', def: 1, min: 0, max: 120, personal: true },
    { key: 'pregnancyCheckAlertBeforeDays', group: 'Alerts (days before)', label: 'Pregnancy check', def: 3, min: 0, max: 120, personal: true },
    { key: 'inseminationAlertBeforeDays', group: 'Alerts (days before)', label: 'Insemination', def: 0, min: 0, max: 120, personal: true },
    { key: 'graduationAlertBeforeDays', group: 'Alerts (days before)', label: 'Graduation', def: 7, min: 0, max: 120, personal: true },
    { key: 'weaningAlertBeforeDays', group: 'Alerts (days before)', label: 'Weaning', def: 7, min: 0, max: 120, personal: true },
];
const DEFAULTS = Object.fromEntries(FIELDS.map(f => [f.key, f.def]));

const personalSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', required: true },
    values: { type: Object, default: {} },
}, { timestamps: true, minimize: false });
personalSchema.index({ user: 1, community: 1 });
const PersonalSettings = mongoose.model('PersonalSettings', personalSchema);

const has = v => v !== undefined && v !== null && v !== '' && !Number.isNaN(Number(v));

// Farm values as saved, including the older field names some documents still use.
function farmValues(doc) {
    const d = doc || {};
    const out = {};
    for (const f of FIELDS) if (has(d[f.key])) out[f.key] = Number(d[f.key]);
    if (!has(out.femaleWeaningDays) && has(d.weaningDays)) out.femaleWeaningDays = Number(d.weaningDays);
    if (!has(out.maleWeaningDays) && has(d.weaningDays)) out.maleWeaningDays = Number(d.weaningDays);
    if (!has(out.inseminationIntervalDays) && has(d.inseminationIntervalMonths)) out.inseminationIntervalDays = Number(d.inseminationIntervalMonths) * 30;
    return out;
}
function personalValues(doc) {
    const v = (doc && doc.values) || {};
    return Object.fromEntries(FIELDS.filter(f => f.personal && has(v[f.key])).map(f => [f.key, Number(v[f.key])]));
}
const resolve = (farmDoc, personalDoc) => ({ ...DEFAULTS, ...farmValues(farmDoc), ...personalValues(personalDoc) });

// Settings that apply to this request (read only: never writes).
async function loadSettings(req, communityFilter) {
    const Settings = mongoose.model('Settings');
    const community = communityFilter && communityFilter.community;
    const [farm, personal] = await Promise.all([
        community ? Settings.findOne({ community }).lean() : null,
        community && req.user ? PersonalSettings.findOne({ user: req.user._id, community }).lean() : null,
    ]);
    return resolve(farm, personal);
}

// Read posted values. Blank = "use the default". Returns { set, unset, errors }.
function parse(body, { personalOnly = false } = {}) {
    const set = {}, unset = [], errors = [];
    for (const f of FIELDS) {
        if (personalOnly && !f.personal) continue;
        if (!(f.key in (body || {}))) continue;
        const raw = String(body[f.key] ?? '').trim();
        if (raw === '') { unset.push(f.key); continue; }
        const n = Number(raw);
        if (!Number.isInteger(n) || n < f.min || n > f.max) errors.push(`${f.label}: enter a whole number from ${f.min} to ${f.max}.`);
        else set[f.key] = n;
    }
    return { set, unset, errors };
}

module.exports = { FIELDS, DEFAULTS, PersonalSettings, farmValues, personalValues, resolve, loadSettings, parse };

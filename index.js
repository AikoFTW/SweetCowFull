// Farm dates (births, calvings...) are plain days. Work in UTC so a day never shifts with the server's location.
process.env.TZ = 'UTC';
const dotenv = require('dotenv');
dotenv.config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const mongoose = require('mongoose');
const fs = require('fs');
const multer = require('multer');
// Insemination model not used in current registry view

// Auth imports
const { loadUser, isAuthenticated, isMember, isAdmin, getCommunityFilter, canManage } = require('./middleware/auth');
const { LIFECYCLE_FIELDS, inHerd, currentCalf, isInHerd, isCurrentCalf, nameOf } = require('./lib/herd');
const cattleSettings = require('./lib/settings');
const { track } = require('./lib/history');
const limit = require('./lib/limit');
const { buildPregnancyInfo } = require('./lib/repro');
const { buildFamily } = require('./lib/family');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const communityRoutes = require('./routes/community');

const app = express();
const PORT = 3000;

// Connect to MongoDB
mongoose.connect(process.env.mongoURI || `mongodb://localhost:27017/`);

const db = mongoose.connection;
db.on('error', console.error.bind(console, 'connection error:'));
db.once('open', () => {
    console.log('Connected to MongoDB');
});

// Define schemas
const cowSchema = new mongoose.Schema({
    ...LIFECYCLE_FIELDS,
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    cowNumber: String,
    cowName: String,
    race: String,
    dob: Date,
    lastCalving: Date,
    notes: String,
    profileImageUrl: String,
    // Pregnancy tracking removed per UI simplification
    motherCowNumber: String,
    motherCowName: String,
    motherCowBreed: String,
    sireBullNumber: String,
    sireBullName: String,
    sireBullBreed: String,
});

const calfSchema = new mongoose.Schema({
    ...LIFECYCLE_FIELDS,
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    calfName: { type: String, required: true },
    calfBreed: { type: String, required: true },
    birthDate: { type: Date, required: true },
    gender: { type: String, enum: ['male','female'], required: true },
    status: { type: String, enum: ['alive','miscarriage','died'], default: 'alive' },
    notes: { type: String },
    profileImageUrl: String,
    motherCowNumber: String,
    motherCowName: String,
    motherCowBreed: String,
    sireBullNumber: String,
    sireBullName: String,
    sireBullBreed: String,
    // Graduation to adult records
    graduated: { type: Boolean, default: false },
    graduatedAt: { type: Date, default: null },
    adultType: { type: String, enum: ['cow','bull',null], default: null },
    adultId: { type: mongoose.Schema.Types.ObjectId, default: null },
});

const bullSchema = new mongoose.Schema({
    ...LIFECYCLE_FIELDS,
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    bullNumber: String,
    bullName: String,
    race: String,
    dob: Date,
    notes: String,
    profileImageUrl: String,
    motherCowNumber: String,
    motherCowName: String,
    motherCowBreed: String,
    sireBullNumber: String,
    sireBullName: String,
    sireBullBreed: String,
    // Mark AI/seminal catalog bulls (no parents, used for insemination only)
    isInsemination: { type: Boolean, default: false },
});

// Basic insemination record (re-introduced for viewer profile calculations)
// A simple structure: which cow, when, and whether pregnancy was confirmed.
// Future enhancements could add technician, method, dose id, etc.
const inseminationSchema = new mongoose.Schema({
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    cowId: { type: mongoose.Schema.Types.ObjectId, ref: 'Cow', required: true },
    date: { type: Date, required: true },
    confirmedPregnant: { type: Boolean, default: false },
    failed: { type: Boolean, default: false }, // manual failure marker
    forced: { type: Boolean, default: false }, // distinguishes forced override attempts
    notes: String,
}, { timestamps: true });

const settingsSchema = new mongoose.Schema({
    // Community-scoped settings (each farm has its own settings)
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    // Core cow timing
    gestationDays: Number,
    dryOffAfterSuccessfulInsemDays: Number,
    changeFeedAfterSuccessfulInsemDays: Number,
    postpartumInseminationStartDays: Number,
    inseminationIntervalDays: Number, // Changed from months to days

    // Alerts
    calvingAlertBeforeDays: Number,
    dryOffAlertBeforeDays: Number,
    changeFeedAlertBeforeDays: Number,
    // New alert lead times
    pregnancyCheckAlertBeforeDays: Number,
    inseminationAlertBeforeDays: Number,
    graduationAlertBeforeDays: Number,
    weaningAlertBeforeDays: Number,

    // Calf management
    // Separate weaning days by sex
    femaleWeaningDays: Number,
    maleWeaningDays: Number,
    // Legacy shared weaning days retained for backward compatibility
    weaningDays: Number,
    // Maturity thresholds (calf -> cow/bull) in months
    femaleMaturityMonths: Number,
    maleMaturityMonths: Number,
    // Legacy fields retained for backward compatibility
    femaleWeaningMonths: Number,
    maleWeaningMonths: Number,
    maleSellAgeMonths: Number,
});

// Create models
const Cow = mongoose.model('Cow', cowSchema);
const Calf = mongoose.model('Calf', calfSchema);
const Bull = mongoose.model('Bull', bullSchema);
const Settings = mongoose.model('Settings', settingsSchema);
// Confirmation records for alert/task acknowledgements with undo
const confirmationSchema = new mongoose.Schema({
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    entityType: { type: String, enum: ['cow','calf','bull'], required: true },
    entityId: { type: mongoose.Schema.Types.ObjectId, required: true },
    type: { type: String, required: true }, // 'calving','dryOff','changeFeed','pregnancyCheck','insemination','graduation'
    when: { type: Date, required: true }, // event date
    alertOn: { type: Date },
    note: String,
    undone: { type: Boolean, default: false },
}, { timestamps: true });
const Confirmation = mongoose.model('Confirmation', confirmationSchema);
const Cattle = require('./models/cattle');
const Insemination = mongoose.model('Insemination', inseminationSchema);
// Audit log model (inline for simplicity)
const auditSchema = new mongoose.Schema({
    community: { type: mongoose.Schema.Types.ObjectId, ref: 'Community', index: true },
    cowId: { type: mongoose.Schema.Types.ObjectId, ref: 'Cow', index: true },
    inseminationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Insemination' },
    action: { type: String, required: true }, // e.g., 'insemination.add','insemination.forced','insemination.delete','insemination.confirm','insemination.fail','insemination.unconfirm','cow.calving.set','cow.calving.clear'
    actor: { type: String, default: 'user' }, // 'user' or 'override'
    at: { type: Date, default: Date.now },
    payload: { type: Object }, // arbitrary details/snapshots for restore
}, { timestamps: true });
const Audit = mongoose.model('Audit', auditSchema);

async function logAudit(entry){
    try{ await Audit.create(entry); } catch(err){ console.error('Audit log error:', err); }
}

// Graduate every ready calf of one farm. Only runs when an admin asks for it.
async function autoGraduateCalves(community){
    try{
        const settings = cattleSettings.resolve(await Settings.findOne({ community }).lean());
        const now = new Date();
        const calves = await Calf.find({ community, ...currentCalf }).lean();
        let promotedCount = 0;
        for (const k of calves){
            if(!k.birthDate || !k.gender) continue;
            if (!getCalfGraduationInfo(k, settings)?.ready) continue;
            // Build adult doc - inherit community from calf
            let adult=null, adultType=null;
            if (k.gender==='female'){
                adultType='cow';
                adult = await Cow.create({
                    cowName: k.calfName || '',
                    cowNumber: '',
                    race: k.calfBreed || '',
                    dob: k.birthDate,
                    notes: (k.notes||'') + `\nGraduated from calf on ${now.toLocaleDateString()}`,
                    profileImageUrl: k.profileImageUrl || '',
                    motherCowNumber: k.motherCowNumber || '',
                    motherCowName: k.motherCowName || '',
                    motherCowBreed: k.motherCowBreed || '',
                    sireBullNumber: k.sireBullNumber || '',
                    sireBullName: k.sireBullName || '',
                    sireBullBreed: k.sireBullBreed || '',
                    community: k.community || null
                });
            } else {
                adultType='bull';
                adult = await Bull.create({
                    bullName: k.calfName || '',
                    bullNumber: '',
                    race: k.calfBreed || '',
                    dob: k.birthDate,
                    notes: (k.notes||'') + `\nGraduated from calf on ${now.toLocaleDateString()}`,
                    profileImageUrl: k.profileImageUrl || '',
                    motherCowNumber: k.motherCowNumber || '',
                    motherCowName: k.motherCowName || '',
                    motherCowBreed: k.motherCowBreed || '',
                    sireBullNumber: k.sireBullNumber || '',
                    sireBullName: k.sireBullName || '',
                    sireBullBreed: k.sireBullBreed || '',
                    community: k.community || null
                });
            }
            await Calf.findByIdAndUpdate(k._id, { graduated: true, graduatedAt: now, adultType, adultId: adult._id });
            // Link to mother cow history if available - use same community filter
            let mother=null; if(k.motherCowNumber && k.community){ mother = await Cow.findOne({ cowNumber: k.motherCowNumber, community: k.community }).lean(); }
            if (mother){ await logAudit({ cowId: mother._id, action:'calf.graduate', actor:'system', payload:{ calfId: k._id, calfName: k.calfName || '', gender: k.gender, adultType, adultId: adult._id }, community: k.community || null }); }
            promotedCount++;
        }
        return { promoted: promotedCount };
    } catch(err){ console.error('autoGraduateCalves error:', err); return { promoted: 0, error: true }; }
}

// Helpers for every page
app.locals.fmtDay = d => { const x = new Date(d); return d && !isNaN(x) ? x.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }) : 'N/A'; };
app.locals.json = v => JSON.stringify(v ?? null).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ''); // safe inside <script>
app.locals.isInHerd = isInHerd;

// Set EJS as the templating engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Serve static files from the public directory
app.use(express.static(path.join(__dirname, 'public')));
// Browsers ask for this on every visit; without it they were sent here after logging in.
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'public', 'images', 'icons', 'logo.png'), { maxAge: '7d' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' })); // For parsing application/x-www-form-urlencoded
app.use(express.json({ limit: '50mb' })); // Middleware to parse JSON data with increased limit for imports

// Session for override access (simple password gate)
const crypto = require('crypto');
const { MongoStore } = require('connect-mongo');
// The secret comes from .env. Without one, a random secret is made once and kept in a private file (not in git),
// so people stay logged in when the app restarts.
function sessionSecret() {
    if (process.env.OVERRIDE_SESSION_SECRET) return process.env.OVERRIDE_SESSION_SECRET;
    const file = path.join(__dirname, '.session-secret');
    try { const saved = fs.readFileSync(file, 'utf8').trim(); if (saved.length >= 32) return saved; } catch (_) { /* first start */ }
    const made = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(file, made, { mode: 0o600 }); }
    catch (e) { console.warn('[security] Set OVERRIDE_SESSION_SECRET in .env; without it people are logged out at every restart.'); }
    return made;
}
app.set('trust proxy', 1); // the site runs behind the web server's proxy
app.use(session({
    secret: sessionSecret(),
    // Logins are kept in the database (collection "sessions")
    store: MongoStore.create({ clientPromise: mongoose.connection.asPromise().then(c => c.getClient()), touchAfter: 24 * 3600, autoRemove: 'interval', autoRemoveInterval: 60 }),
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, httpOnly: true, sameSite: 'lax', secure: 'auto' } // 7 days for auth sessions
}));

// Load user into request context
app.use(loadUser);

// Expose override flag to templates
app.use((req,res,next)=>{
    res.locals.cowOverride = !!req.session.cowOverride;
    next();
});

// Middleware to set default title
app.use((req, res, next) => {
    res.locals.title = '';
    res.locals.currentPath = req.originalUrl.split('?')[0];
    res.locals.canManage = canManage(req);
    // Last change made by this person, shown once on the next page with an Undo button
    res.locals.lastChange = null;
    if (req.method === 'GET' && (req.headers.accept || '').includes('text/html') && req.session.lastChange) {
        if (Date.now() - req.session.lastChange.at < 20000) res.locals.lastChange = req.session.lastChange;
        delete req.session.lastChange;
    }
    next();
});

// Auth routes (login, register, logout) - no auth required
app.use('/auth', authRoutes);

// Admin routes (SuperAdmin only)
app.use('/admin', adminRoutes);

// Community routes (Admin/Owner of community)
app.use('/community', communityRoutes);

// Select community page
app.get('/select-community', isAuthenticated, async (req, res) => {
    const User = require('./models/user');
    const user = await User.findById(req.session.userId)
        .populate('memberships.community')
        .lean();
    res.render('select-community', { 
        title: 'Select Community', 
        memberships: user.memberships || [] 
    });
});

// All remaining routes require authentication
app.use(isAuthenticated);
app.use(isMember);

// Sold & died, review list, history and undo
app.use(require('./routes/herd'));

// Replace mock data with database queries
app.get('/', async (req, res) => {
    try {
        // Build community filter - SuperAdmin sees all, others see only their community
        const communityFilter = getCommunityFilter(req);
        
        const [cows, calves, bulls, settings, insems, confirms] = await Promise.all([
            Cow.find({ ...communityFilter, ...inHerd }).lean(),
            Calf.find({ ...communityFilter, ...currentCalf }).lean(),
            Bull.find({ ...communityFilter, ...inHerd }).lean(),
            cattleSettings.loadSettings(req, communityFilter),
            Insemination.find(communityFilter).lean(),
            Confirmation.find({ ...communityFilter, undone: { $ne: true } }).lean(),
        ]);
        const alerts = buildAlerts({ cows, calves, bulls, settings, insems, confirmations: confirms });
        res.render('index', { title: 'FermaTech Dashboard', cows, calves, bulls, alerts });
    } catch (error) {
        console.error('Error fetching data:', error);
        res.status(500).send('Internal Server Error');
    }
});

// Everything there is to do for each animal, without what was already confirmed
function buildEvents({ cows, calves, settings, insems, confirmations }){
    cows = cows.filter(isInHerd); calves = calves.filter(isCurrentCalf); // sold, died and grown-up animals get no alerts
    const lead = {
        calving: settings?.calvingAlertBeforeDays ?? 10,
        dryOff: settings?.dryOffAlertBeforeDays ?? 1,
        changeFeed: settings?.changeFeedAlertBeforeDays ?? 1,
        pregnancyCheck: settings?.pregnancyCheckAlertBeforeDays ?? 3,
        insemination: settings?.inseminationAlertBeforeDays ?? 0,
        graduation: settings?.graduationAlertBeforeDays ?? 7,
        weaning: settings?.weaningAlertBeforeDays ?? 7,
    };
    const events=[];
    const byCowId = new Map(cows.map(c=> [String(c._id), c]));
    const cowInsems = new Map();
    for(const r of insems){ const k=String(r.cowId); if(!cowInsems.has(k)) cowInsems.set(k, []); cowInsems.get(k).push(r); }
    // Cow-based events using reproduction info
    for(const cow of cows){
        const records = (cowInsems.get(String(cow._id))||[]).sort((a,b)=> new Date(b.date)-new Date(a.date));
        const repro = buildPregnancyInfo(cow, settings, records);
        const push = (date,type,label,meta)=>{ if(!date) return; const when=new Date(date); const alertDate=new Date(when); const l=lead[type]||0; alertDate.setDate(alertDate.getDate()-l); events.push({ when, alertDate, type, label, entity:{ type:'cow', id:String(cow._id), name:cow.cowName||cow.cowNumber||'Cow', number:cow.cowNumber||'' }, meta }); };
        if(repro.retryWindowEnd){ push(repro.retryWindowEnd,'pregnancyCheck','Pregnancy check', { latestId: repro.latest? String(repro.latest._id):null }); }
        if(repro.status==='Open' && repro.nextInseminationEarliest){ push(repro.nextInseminationEarliest,'insemination','Earliest insemination',{}); }
        if(repro.dryOffDate){ push(repro.dryOffDate,'dryOff','Dry-Off',{}); }
        if(repro.changeFeedDate){ push(repro.changeFeedDate,'changeFeed','Change Feed',{}); }
        if(repro.estCalving){ push(repro.estCalving,'calving','Estimated Calving',{}); }
    }
    // Calf weaning + graduations
    for(const calf of calves){
        if(!calf.birthDate || !calf.gender) continue;
        if(getCalfGraduationInfo(calf, settings)?.ready) continue; // old enough to be a cow or bull: only graduation is asked, as on Farm Stats
        // Weaning
        const wDays = calf.gender==='female' ? (settings?.femaleWeaningDays ?? 180) : (settings?.maleWeaningDays ?? 180);
        const wTarget = new Date(calf.birthDate); wTarget.setDate(wTarget.getDate()+wDays);
        const wName = calf.calfName||'Calf'; const wLabel = `Weaning (${calf.gender})`;
        const wWhen = wTarget; const wAlertDate = new Date(wWhen); wAlertDate.setDate(wAlertDate.getDate()-(lead.weaning||0));
        events.push({ when: wWhen, alertDate: wAlertDate, type:'weaning', label: wLabel, entity:{ type:'calf', id:String(calf._id), name: wName }, meta:{} });
    }
    // Calf graduations
    for(const calf of calves){ if(calf.graduated) continue; if(!calf.birthDate || !calf.gender) continue; const months = calf.gender==='female' ? (settings?.femaleMaturityMonths ?? 24) : (settings?.maleMaturityMonths ?? 24); const target = new Date(calf.birthDate); target.setMonth(target.getMonth()+months); const name=calf.calfName||'Calf'; const label=`Graduate (${calf.gender})`; const when=target; const alertDate=new Date(when); alertDate.setDate(alertDate.getDate()-(lead.graduation||0)); events.push({ when, alertDate, type:'graduation', label, entity:{ type:'calf', id:String(calf._id), name }, meta:{} }); }
    // Exclude confirmed (not undone)
    const confKey = (e)=> `${e.entity.type}:${e.entity.id}:${e.type}:${new Date(e.when).toISOString().slice(0,10)}`;
    const confirmed = new Set((confirmations||[]).filter(c=> !c.undone).map(c=> `${c.entityType}:${String(c.entityId)}:${c.type}:${new Date(c.when).toISOString().slice(0,10)}`));
    // Weaning and graduation happen once per calf, so a confirmation still counts if the age setting changes later.
    const onceDone = new Set((confirmations||[]).filter(c=> !c.undone && ['weaning','graduation'].includes(c.type)).map(c=> `${String(c.entityId)}:${c.type}`));
    return events.filter(e=> !confirmed.has(confKey(e)) && !onceDone.has(`${e.entity.id}:${e.type}`));
}

// The reminders that are showing now, for each animal: { cowOrCalfId: [{ type, label, when, late }] }. Same rules as the home page.
function activeAlerts(data){
    const now = new Date(), today = new Date(now); today.setHours(0,0,0,0);
    const out = {};
    for(const ev of buildEvents(data)){
        if(ev.alertDate > now) continue;
        // An open cow can be inseminated from that day on, so that one is never late
        (out[ev.entity.id] ||= []).push({ type: ev.type, label: ev.label, when: ev.when, late: ev.type!=='insemination' && ev.when < today });
    }
    for(const list of Object.values(out)) list.sort((a,b)=> a.when-b.when);
    return out;
}

// Build alerts for a given anchor date (defaults to now). Week starts on Sunday.
function buildAlerts(data, anchorDate){
    const now = anchorDate ? new Date(anchorDate) : new Date();
    const startOfWeek = new Date(now);
    const day = startOfWeek.getDay(); // 0=Sun
    startOfWeek.setDate(startOfWeek.getDate() - day); // move back to Sunday
    startOfWeek.setHours(0,0,0,0);
    const endOfWeek = new Date(startOfWeek); endOfWeek.setDate(endOfWeek.getDate()+7);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth()+1, 0); endOfMonth.setHours(23,59,59,999);
    const filtered = buildEvents(data);
    // Derive weekly buckets and month markers
    // Build week day buckets using local midday to avoid UTC JSON shift to previous/next day
    const weekDays = [];
    for(let i=0;i<7;i++){
        const d = new Date(startOfWeek);
        d.setDate(d.getDate()+i);
        const uiDate = new Date(d);
        uiDate.setHours(12,0,0,0); // use 12:00 local time for stable client rendering
        weekDays.push(uiDate);
    }
    const week = weekDays.map(d=> ({ date: d, items: [] }));
    // Week by alertDate (for weekly alerts display)
    const weekAlerts = weekDays.map(d=> ({ date: d, items: [] }));
    const monthDays = []; const totalDays=endOfMonth.getDate(); for(let i=1;i<=totalDays;i++){ monthDays.push({ day:i, items:[] }); }
    const monthDueDays = []; for(let i=1;i<=totalDays;i++){ monthDueDays.push({ day:i, items:[] }); }
    for(const ev of filtered){
        // Monthly alerts (Upcoming): dots reflect alertDate
        if(ev.alertDate >= startOfMonth && ev.alertDate <= endOfMonth){ const idx = ev.alertDate.getDate(); monthDays[idx-1].items.push(ev); }
        // Monthly tasks calendar: reflect actual event due date
        if(ev.when >= startOfMonth && ev.when <= endOfMonth){ const di = new Date(ev.when).getDate(); monthDueDays[di-1].items.push(ev); }
        // Weekly: tasks due on their event date (when)
        if(ev.when >= startOfWeek && ev.when < endOfWeek){ const wi = Math.floor((ev.when - startOfWeek)/(1000*60*60*24)); if(week[wi]) week[wi].items.push(ev); }
        // Weekly alerts: alerts occurring on their alertDate
        if(ev.alertDate >= startOfWeek && ev.alertDate < endOfWeek){ const wai = Math.floor((ev.alertDate - startOfWeek)/(1000*60*60*24)); if(weekAlerts[wai]) weekAlerts[wai].items.push(ev); }
    }
    // Past due: alerts whose alertDate is before the real current day (not anchor)
    const realTodayStart = new Date(); realTodayStart.setHours(0,0,0,0);
    const pastDue = filtered.filter(ev=> ev.alertDate < realTodayStart)
            .sort((a,b)=> new Date(a.alertDate) - new Date(b.alertDate))
            .slice(0,100);
    return { 
        week, 
        weekAlerts,
        month: { year: now.getFullYear(), monthIndex: now.getMonth(), days: monthDays },
        monthDue: { year: now.getFullYear(), monthIndex: now.getMonth(), days: monthDueDays },
        pastDue 
    };
}

// Alerts API to support dynamic week switching
app.get('/alerts', async (req,res)=>{
    try{
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const anchor = req.query.anchor; const when = anchor ? new Date(anchor) : new Date();
        const [cows, calves, settings, insems, confirms] = await Promise.all([
            Cow.find(communityFilter).lean(), 
            Calf.find(communityFilter).lean(), 
            cattleSettings.loadSettings(req, communityFilter), 
            Insemination.find(communityFilter).lean(), 
            Confirmation.find({ ...communityFilter, undone: { $ne: true } }).lean()
        ]);
        const data = buildAlerts({ cows, calves, settings, insems, confirmations: confirms }, when);
        res.json(data);
    }catch(err){ console.error('alerts api error', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Confirm/Undo endpoints
app.post('/confirmation', async (req,res)=>{
    try{
        const { entityType, entityId, type, when, alertOn, note } = req.body || {};
        if(!entityType || !entityId || !type || !when) return res.status(400).json({ error:'Missing fields' });
        if(!['cow','calf','bull'].includes(entityType)) return res.status(400).json({ error:'Invalid entityType' });
        if(!mongoose.isValidObjectId(entityId)) return res.status(400).json({ error:'Invalid entityId' });
        // Only animals of this farm
        const animal = await { cow: Cow, calf: Calf, bull: Bull }[entityType].findOne({ _id: entityId, ...getCommunityFilter(req) }).lean();
        if(!animal) return res.status(404).json({ error:'Animal not found' });
        // A calf is weaned or graduated once: a second tap must not save it twice
        if(['weaning','graduation'].includes(type)){
            const already = await Confirmation.findOne({ entityId, type, undone: { $ne: true } }).lean();
            if(already) return res.json(already);
        }
        const t = await track(req, [[Confirmation, { entityId }]]);
        // Add community for data isolation
        const doc = await Confirmation.create({ 
            community: req.communityId || null,
            entityType, entityId, type, 
            when:new Date(when), 
            alertOn: alertOn? new Date(alertOn): undefined, 
            note: note||'' 
        });
        await t.save('task.confirm', `Marked ${type.replace(/([A-Z])/g,' $1').toLowerCase()} done for ${nameOf(entityType, animal)}`, { link:`/profile/${entityType}/${entityId}` });
        return res.status(201).json(doc);
    }catch(err){ console.error('confirmation create error', err); res.status(500).json({ error:'Internal Server Error' }); }
});

app.post('/confirmation/:id/undo', async (req,res)=>{
    try{ 
        const { id }=req.params; 
        if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid id' }); 
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const t = await track(req, [[Confirmation, { _id: id, ...communityFilter }]]);
        const doc = await Confirmation.findOneAndUpdate({ _id: id, ...communityFilter }, { undone: true }, { returnDocument: 'after' }); 
        if(!doc) return res.status(404).json({ error:'Not found' }); 
        await t.save('task.unconfirm', `Reopened a ${doc.type.replace(/([A-Z])/g,' $1').toLowerCase()} task`, { link:`/profile/${doc.entityType}/${doc.entityId}` });
        res.json(doc); 
    }catch(err){ console.error('confirmation undo error', err); res.status(500).json({ error:'Internal Server Error' }); }
});

app.get('/confirmations', async (req,res)=>{
    try{ 
        const { entityType, entityId } = req.query; 
        if(!entityType || !entityId) return res.status(400).json({ error:'Missing params' }); 
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const list = await Confirmation.find({ ...communityFilter, entityType, entityId }).sort({ createdAt:-1 }).lean(); 
        res.json(list); 
    }catch(err){ console.error('confirmations list error', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Range query for confirmations across all entities (for dashboard completed view)
app.get('/confirmations-range', async (req,res)=>{
    try{
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const { from, to } = req.query;
        if(!from || !to) return res.status(400).json({ error:'Missing from/to' });
        const start = new Date(from+'T00:00:00');
        const end = new Date(to+'T23:59:59');
        const list = await Confirmation.find({ ...communityFilter, undone: { $ne: true }, when: { $gte: start, $lte: end } }).lean();
        // Enrich with entity names for display on dashboard
        const cowIds = [...new Set(list.filter(c=> c.entityType==='cow').map(c=> String(c.entityId)))];
        const calfIds = [...new Set(list.filter(c=> c.entityType==='calf').map(c=> String(c.entityId)))];
        const bullIds = [...new Set(list.filter(c=> c.entityType==='bull').map(c=> String(c.entityId)))];
        const [cowDocs, calfDocs, bullDocs] = await Promise.all([
            cowIds.length? Cow.find({ ...communityFilter, _id: { $in: cowIds } }).select('cowName cowNumber').lean() : [],
            calfIds.length? Calf.find({ ...communityFilter, _id: { $in: calfIds } }).select('calfName').lean() : [],
            bullIds.length? Bull.find({ ...communityFilter, _id: { $in: bullIds } }).select('bullName bullNumber').lean() : [],
        ]);
        const cowMap = new Map(cowDocs.map(d=> [String(d._id), (d.cowName || (d.cowNumber? ('#'+d.cowNumber) : 'Cow'))]));
        const calfMap = new Map(calfDocs.map(d=> [String(d._id), (d.calfName || 'Calf')]));
        const bullMap = new Map(bullDocs.map(d=> [String(d._id), (d.bullName || (d.bullNumber? ('#'+d.bullNumber) : 'Bull'))]));
        const withNames = list.map(c=>{
            const id = String(c.entityId);
            let nm = '';
            if(c.entityType==='cow') nm = cowMap.get(id) || '';
            else if(c.entityType==='calf') nm = calfMap.get(id) || '';
            else if(c.entityType==='bull') nm = bullMap.get(id) || '';
            return { ...c, entityName: nm };
        });
        res.json(withNames);
    }catch(err){ console.error('confirmations-range error', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Route for Cattle Management page
app.get('/cattle-management', (req, res) => {
    res.render('cattle-management', { title: 'Cattle Management' });
});

// Global cattle history: list all miscarriages and calf losses
// A calf that died or was miscarried before its details were known has no calf page: only the calving note keeps it
async function lossesWithoutCalf(filter){
    const audits = await Audit.find({ ...filter, action:'cow.calving.set' }).sort({ createdAt:-1 }).lean();
    return audits.flatMap(a=>{
        const p = a.payload || {}, found = /^Outcome: (Died|Miscarriage)$/m.exec(p.notes || '');
        const status = p.outcome || (found && found[1].toLowerCase());
        return p.calfId || !status ? [] : [{ id:'', cowId:String(a.cowId), name:'', status, birthDate:p.to, notes:p.notes || '' }];
    });
}
app.get('/cattle-management/history', async (req,res)=>{
    try{
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const losses = await Calf.find({ ...communityFilter, status: { $in:['miscarriage','died'] } }).sort({ birthDate:-1 }).lean();
        const motherNums = [...new Set(losses.map(l=> l.motherCowNumber).filter(Boolean))];
        const mothersByNum = new Map((await Cow.find({ ...communityFilter, cowNumber: { $in: motherNums } }).lean()).map(c=> [c.cowNumber, c]));
        const items = losses.map(l=> ({
            id: String(l._id),
            name: l.calfName,
            status: l.status,
            birthDate: l.birthDate,
            notes: l.notes || '',
            motherNumber: l.motherCowNumber || '',
            motherName: (l.motherCowNumber && mothersByNum.get(l.motherCowNumber)?.cowName) || '',
        }));
        const unnamed = await lossesWithoutCalf(communityFilter);
        const cowsById = new Map((await Cow.find({ ...communityFilter, _id: { $in: unnamed.map(l=> l.cowId) } }).lean()).map(c=> [String(c._id), c]));
        for(const l of unnamed){ const m = cowsById.get(l.cowId); items.push({ ...l, motherId: m ? l.cowId : '', motherNumber: m?.cowNumber || '', motherName: m?.cowName || '' }); }
        items.sort((a,b)=> new Date(b.birthDate || 0) - new Date(a.birthDate || 0));
        res.render('cattle-history', { title:'Cattle History', losses: items });
    }catch(err){ console.error('Global cattle history error:', err); res.status(500).send('Internal Server Error'); }
});

// My settings: personal alert lead times, on top of the farm's settings. Opening the page never writes.
app.get('/settings', async (req, res) => {
    try {
        const community = getCommunityFilter(req).community || null;
        const [farmDoc, mine] = await Promise.all([
            community ? Settings.findOne({ community }).lean() : null,
            community ? cattleSettings.PersonalSettings.findOne({ user: req.user._id, community }).lean() : null,
        ]);
        res.render('settings', {
            title: 'My Settings', fields: cattleSettings.FIELDS, hasFarm: !!community,
            farmResolved: cattleSettings.resolve(farmDoc), personal: cattleSettings.personalValues(mine),
            success: req.query.success || null, error: req.query.error || null,
        });
    } catch (error) {
        console.error('Error fetching settings:', error);
        res.status(500).send('Internal Server Error');
    }
});

app.post('/settings', async (req, res) => {
    try {
        const { PersonalSettings } = cattleSettings;
        if (!req.communityId) return res.redirect('/settings?error=' + encodeURIComponent('Choose a farm first.'));
        const { set, unset, errors } = cattleSettings.parse(req.body, { personalOnly: true });
        if (errors.length) return res.redirect('/settings?error=' + encodeURIComponent(errors.join(' ')));
        const who = { user: req.user._id, community: req.communityId };
        const t = await track(req, [[PersonalSettings, who]]);
        const doc = await PersonalSettings.findOne(who) || new PersonalSettings(who);
        const values = { ...(doc.values || {}), ...set };
        unset.forEach(k => delete values[k]);
        doc.values = values; doc.markModified('values');
        await doc.save();
        await t.save('settings.personal', 'Changed personal alert settings', { link: '/settings' });
        res.redirect('/settings?success=' + encodeURIComponent('Your alert settings were saved.'));
    } catch (error) {
        console.error('Error updating settings:', error);
        res.redirect('/settings?error=' + encodeURIComponent('Could not save the settings.'));
    }
});

// Older download addresses still work. Import and export live in lib/backup.js (page: /community/data).
app.get('/export/:type', isAdmin, require('./lib/backup').download);

// Route for Cattle Registry
app.get('/cattle-registry', async (req, res) => {
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // ?show=all also lists animals that left the herd and calves that grew up
        const showAll = req.query.show === 'all';
        const [cows, calves, bulls] = await Promise.all([
            Cow.find({ ...communityFilter, ...(showAll ? {} : inHerd) }).lean(),
            Calf.find({ ...communityFilter, ...(showAll ? {} : currentCalf) }).lean(),
            Bull.find({ ...communityFilter, ...(showAll ? {} : inHerd) }).lean(),
        ]);
        res.render('cattle-registry', { title: 'Cattle Registry', cows, calves, bulls, showAll });
    } catch (error) {
        console.error('Error fetching cattle data:', error);
        res.status(500).send('Internal Server Error');
    }
});

// Route for Cattle Viewer
app.get('/cattle-viewer', async (req, res) => {
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const [cows, calves, bulls, settings, insems, confirmations] = await Promise.all([
            Cow.find({ ...communityFilter, ...inHerd }).lean(),
            Calf.find({ ...communityFilter, ...currentCalf }).lean(),
            Bull.find({ ...communityFilter, ...inHerd }).lean(),
            cattleSettings.loadSettings(req, communityFilter),
            Insemination.find(communityFilter).lean(),
            Confirmation.find({ ...communityFilter, undone: { $ne: true } }).lean(),
        ]);
        res.render('cattle-viewer', { title: 'Cattle Viewer', cows, calves, bulls, settings, inseminations: insems, alerts: activeAlerts({ cows, calves, settings, insems, confirmations }) });
    } catch (err) {
        console.error('Error loading Cattle Viewer:', err);
        res.status(500).send('Internal Server Error');
    }
});

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'public', 'uploads', 'profiles');
fs.mkdirSync(uploadsDir, { recursive: true });

// Configure Multer for image uploads
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadsDir);
    },
    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        const safeExt = ['.jpg','.jpeg','.png','.gif','.webp'].includes(ext) ? ext : '.jpg';
        const name = `${Date.now()}-${Math.random().toString(36).slice(2,8)}${safeExt}`;
        cb(null, name);
    }
});
const fileFilter = (req, file, cb) => {
    if (/^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed'));
};
const upload = multer({ storage, fileFilter, limits: { fileSize: 5 * 1024 * 1024 } });

// Upload profile image and update entity
// A photo that is too big or not a picture gets a clear answer instead of an error page
const photo = (req, res, next) => upload.single('image')(req, res, err => err
    ? res.status(400).send(err.code === 'LIMIT_FILE_SIZE' ? 'The photo is too big. The limit is 5 MB.' : 'Please choose a picture: JPG, PNG, GIF or WebP.')
    : next());

app.post('/profile/:type/:id/upload-image', photo, async (req, res) => {
    try {
        const { type, id } = req.params;
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        let Model;
        if (type === 'cow') Model = Cow;
        else if (type === 'bull') Model = Bull;
        else if (type === 'calf') Model = Calf;
        else return res.status(400).json({ error: 'Invalid type' });

        const urlPath = `/uploads/profiles/${req.file.filename}`;
        const t = await track(req, [[Model, { _id: id, ...communityFilter }]]);
        const updated = await Model.findOneAndUpdate({ _id: id, ...communityFilter }, { profileImageUrl: urlPath }, { returnDocument: 'after' }).lean();
        if (!updated) return res.status(404).json({ error: `${type} not found` });
        await t.save('photo', `Changed the photo of ${nameOf(type, updated)}`, { link:`/profile/${type}/${id}` });
        return res.json({ url: urlPath, item: updated });
    } catch (err) {
        console.error('Upload error:', err);
        return res.status(500).json({ error: 'Upload failed' });
    }
});

// Generic profile page routes (read-only view + optional inline edit later)
// Extended reproduction computation covering cycle windows and management dates.
// (cycle calculation lives in lib/repro.js)
app.get('/profile/cow/:id', async (req,res)=>{
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const [cow, settings, insems] = await Promise.all([
            Cow.findOne({ _id: req.params.id, ...communityFilter }).lean(),
            cattleSettings.loadSettings(req, communityFilter),
            Insemination.find({ cowId: req.params.id, ...communityFilter }).lean()
        ]);
        if (!cow) return res.status(404).render('error', { title: 'Not registered', error: { status: 404 }, message: 'This cow could not be found.' });
        const repro = buildPregnancyInfo(cow, settings, insems);
        res.render('profile-cow', { title:'Cow Profile', cow, settings, insems, repro, override: !!req.session.cowOverride });
    } catch (err){
        console.error(err); res.status(500).send('Internal Server Error');
    }
});

// Cow history: combine audit events and key insemination records
app.get('/cow/:id/history', async (req,res)=>{
    try{
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // Only return important events: pregnancies (confirm/unconfirm/fail) and calvings (set)
        const audits = await Audit.find({ cowId:id, ...communityFilter }).sort({ createdAt:-1 }).lean();
        const items = [];
        const allowedInsem = new Set(['insemination.confirm','insemination.unconfirm','insemination.fail']);
        for (const a of audits){
            const base = { id: String(a._id), action:a.action, at:a.createdAt || a.at || new Date(), actor:a.actor||'user' };
            if (allowedInsem.has(a.action)){
                items.push({ ...base, type:'insemination', details:a.payload||{} });
            } else if (a.action === 'cow.calving.set'){
                let calf=null;
                if (a.payload && a.payload.calfId){ try{ calf = await Calf.findOne({ _id: a.payload.calfId, ...communityFilter }).lean(); }catch(_){} }
                items.push({ ...base, type:'calving', details:a.payload||{}, calf: calf ? { id:String(calf._id), name: calf.calfName, status: calf.status, birthDate: calf.birthDate } : null });
            } else if (a.action === 'calf.graduate'){
                // Graduation event: include created adult info
                let adult=null;
                if (a.payload && a.payload.adultId && a.payload.adultType){
                    try{
                        adult = a.payload.adultType==='cow' ? await Cow.findOne({ _id: a.payload.adultId, ...communityFilter }).lean() : await Bull.findOne({ _id: a.payload.adultId, ...communityFilter }).lean();
                    }catch(_){ }
                }
                items.push({ ...base, type:'graduate', details:a.payload||{}, adult: adult ? { id:String(adult._id), type:a.payload.adultType, name: adult.cowName || adult.bullName || '', number: adult.cowNumber || adult.bullNumber || '' } : null });
            }
            // All other actions are available via the full audit endpoint
        }
        res.json({ items });
    }catch(err){ console.error('Cow history error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Cow-specific losses (miscarriages/died)
app.get('/cow/:id/losses', async (req,res)=>{
    try{
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean(); if(!cow) return res.status(404).json({ error:'Cow not found' });
        const calves = !cow.cowNumber ? [] : await Calf.find({ motherCowNumber: cow.cowNumber, status: { $in:['miscarriage','died'] }, ...communityFilter }).sort({ birthDate:-1 }).lean();
        const unnamed = await lossesWithoutCalf({ cowId: id, ...communityFilter });
        res.json({ items: [...calves.map(c=> ({ id:String(c._id), name:c.calfName, status:c.status, birthDate:c.birthDate })), ...unnamed] });
    }catch(err){ console.error('Cow losses error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

app.get('/profile/bull/:id', async (req,res)=>{
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const bull = await Bull.findOne({ _id: req.params.id, ...communityFilter }).lean();
        if (!bull) return res.status(404).render('error', { title: 'Not registered', error: { status: 404 }, message: 'This bull could not be found.' });
        res.render('profile-bull', { title:'Bull Profile', bull });
    } catch (err){ console.error(err); res.status(500).send('Internal Server Error'); }
});

// Bull history: graduated-from-calf
app.get('/bull/:id/history', async (req,res)=>{
    try{
        const { id } = req.params; if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid bull id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const bull = await Bull.findOne({ _id: id, ...communityFilter }).lean(); if(!bull) return res.status(404).json({ error:'Bull not found' });
        const fromCalves = await Calf.find({ adultType:'bull', adultId:id, ...communityFilter }).lean();
        const items = (fromCalves||[]).map(k=> ({ type:'graduate', at: k.graduatedAt || k.birthDate || new Date(), details:{ fromCalfId: k._id, fromCalfName: k.calfName||'' } , calf: { id:String(k._id), name:k.calfName||'' } }));
        res.json({ items });
    }catch(err){ console.error('Bull history error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// One-time normalization endpoint to backfill missing isInsemination field on legacy bulls.
// POST used to avoid accidental triggering via link prefetch. SuperAdmin only (see routes/admin.js).
app.post('/admin/normalize-bulls', async (req,res)=>{
    try {
        const result = await Bull.updateMany({ isInsemination: { $exists: false } }, { $set: { isInsemination: false } });
        res.json({ updated: result.modifiedCount });
    } catch(err){
        console.error('Normalization error:', err);
        res.status(500).json({ error: 'Failed to normalize bulls' });
    }
});

// Admin endpoint to run graduation now (override required)
app.post('/admin/graduate-calves', async (req,res)=>{
    try{
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        if(!req.communityId) return res.status(400).json({ error:'Choose a farm first' });
        const farm = { community: req.communityId };
        const t = await track(req, [[Calf, farm], [Cow, farm], [Bull, farm], [Audit, { ...farm, action:'calf.graduate' }]]);
        const result = await autoGraduateCalves(req.communityId);
        await t.save('calf.graduate', `Graduated ${result.promoted} calves`);
        res.json({ ok:true, ...result });
    }catch(err){ console.error('Graduate calves error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Calves graduate only when somebody presses Graduate. (A daily timer used to do it for every
// farm with one farm's settings, which is how unexpected cows and bulls appeared.)

// Lookup by cow number (for lineage links)
app.get('/profile/cow/number/:number', async (req,res)=>{
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const cow = await Cow.findOne({ cowNumber: req.params.number, ...communityFilter }).lean();
        if (!cow) return res.status(404).render('error', { title: 'Not registered', error: { status: 404 }, message: `No cow with number ${req.params.number} is registered in this farm.` });
        const [settings, insems] = await Promise.all([
            cattleSettings.loadSettings(req, communityFilter),
            Insemination.find({ cowId: cow._id, ...communityFilter }).lean()
        ]);
        const repro = buildPregnancyInfo(cow, settings, insems);
        res.render('profile-cow', { title:'Cow Profile', cow, settings, insems, repro, override: !!req.session.cowOverride });
    } catch (err){ console.error(err); res.status(500).send('Internal Server Error'); }
});

// Lookup by bull number
app.get('/profile/bull/number/:number', async (req,res)=>{
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const bull = await Bull.findOne({ bullNumber: req.params.number, ...communityFilter }).lean();
        if (!bull) return res.status(404).render('error', { title: 'Not registered', error: { status: 404 }, message: `No bull with number ${req.params.number} is registered in this farm.` });
        res.render('profile-bull', { title:'Bull Profile', bull });
    } catch (err){ console.error(err); res.status(500).send('Internal Server Error'); }
});

function getCalfGraduationInfo(calf, settings){
    if(!calf || !calf.birthDate || !calf.gender || !isInHerd(calf)) return null;
    const femaleMonths = settings?.femaleMaturityMonths ?? 24;
    const maleMonths = settings?.maleMaturityMonths ?? 24;
    const thresholdMonths = calf.gender==='female' ? femaleMonths : maleMonths;
    const birth = new Date(calf.birthDate);
    const target = new Date(birth);
    target.setMonth(target.getMonth() + thresholdMonths);
    const now = new Date();
    const msLeft = target - now;
    const daysLeft = Math.ceil(msLeft / (1000*60*60*24));
    return { targetDate: target, daysLeft, ready: msLeft <= 0 };
}

app.get('/profile/calf/:id', async (req,res)=>{
    try {
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const calf = await Calf.findOne({ _id: req.params.id, ...communityFilter }).lean();
        if (!calf) return res.status(404).send('Calf not found');
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        const gradInfo = getCalfGraduationInfo(calf, settings);
        res.render('profile-calf', { title:'Calf Profile', calf, gradInfo, override: !!req.session.cowOverride });
    } catch (err){ console.error(err); res.status(500).send('Internal Server Error'); }
});

// Calf history: graduation and losses
app.get('/calf/:id/history', async (req,res)=>{
    try{
        const { id } = req.params; if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid calf id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const calf = await Calf.findOne({ _id: id, ...communityFilter }).lean(); if(!calf) return res.status(404).json({ error:'Calf not found' });
        const items = [];
        if (calf.status && ['miscarriage','died'].includes(calf.status)){
            items.push({ type:'loss', at: calf.birthDate || new Date(), details:{ status: calf.status, name: calf.calfName||'' } });
        }
        if (calf.graduated){
            let adult=null; if (calf.adultId && calf.adultType){ try{ adult = calf.adultType==='cow' ? await Cow.findOne({ _id: calf.adultId, ...communityFilter }).lean() : await Bull.findOne({ _id: calf.adultId, ...communityFilter }).lean(); }catch(_){} }
            items.push({ type:'graduate', at: calf.graduatedAt || new Date(), details:{ adultType: calf.adultType, adultId: calf.adultId, calfName: calf.calfName||'' }, adult: adult ? { id:String(adult._id), type: calf.adultType, name: adult.cowName || adult.bullName || '', number: adult.cowNumber || adult.bullNumber || '' } : null });
        }
        res.json({ items });
    }catch(err){ console.error('Calf history error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Manual calf graduation endpoint (no auto-graduation)
app.post('/calf/:id/graduate', async (req,res)=>{
    try{
        const { id } = req.params; if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid calf id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const calf = await Calf.findOne({ _id: id, ...communityFilter });
        if(!calf) return res.status(404).json({ error:'Calf not found' });
        if(calf.graduated) return res.status(409).json({ error:'Calf already graduated' });
        if(!isCurrentCalf(calf)) return res.status(409).json({ error:'This calf is no longer in the herd' });
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        const info = getCalfGraduationInfo(calf, settings);
        const forced = !!req.body?.forced;
        const overrideActive = !!req.session.cowOverride;
        if((!info || !info.ready) && !(forced && overrideActive)){
            return res.status(400).json({ error:'Calf not ready for graduation' });
        }
        const farm = { community: calf.community || null };
        const t = await track(req, [[Calf, { _id: id }], [Cow, farm], [Bull, farm], [Audit, { ...farm, action:'calf.graduate' }]]);
        const now = new Date();
        let adult=null, adultType=null;
        if(calf.gender==='female'){
            adultType='cow';
            adult = await Cow.create({
                cowName: calf.calfName || '',
                cowNumber: '',
                race: calf.calfBreed || '',
                dob: calf.birthDate,
                notes: (calf.notes||'') + `\nGraduated from calf on ${now.toLocaleDateString()}`,
                profileImageUrl: calf.profileImageUrl || '',
                motherCowNumber: calf.motherCowNumber || '',
                motherCowName: calf.motherCowName || '',
                motherCowBreed: calf.motherCowBreed || '',
                sireBullNumber: calf.sireBullNumber || '',
                sireBullName: calf.sireBullName || '',
                sireBullBreed: calf.sireBullBreed || '',
                community: calf.community || null
            });
        } else {
            adultType='bull';
            adult = await Bull.create({
                bullName: calf.calfName || '',
                bullNumber: '',
                race: calf.calfBreed || '',
                dob: calf.birthDate,
                notes: (calf.notes||'') + `\nGraduated from calf on ${now.toLocaleDateString()}`,
                profileImageUrl: calf.profileImageUrl || '',
                motherCowNumber: calf.motherCowNumber || '',
                motherCowName: calf.motherCowName || '',
                motherCowBreed: calf.motherCowBreed || '',
                sireBullNumber: calf.sireBullNumber || '',
                sireBullName: calf.sireBullName || '',
                sireBullBreed: calf.sireBullBreed || '',
                community: calf.community || null
            });
        }
        calf.graduated = true; calf.graduatedAt = now; calf.adultType = adultType; calf.adultId = adult._id; await calf.save();
        // Link audit to mother cow if available
        const actor = (forced && overrideActive) ? 'override' : 'user';
        if(calf.motherCowNumber){ const mother = await Cow.findOne({ cowNumber: calf.motherCowNumber, ...communityFilter }).lean(); if(mother){ await logAudit({ cowId: mother._id, action:'calf.graduate', actor, payload:{ calfId: calf._id, calfName: calf.calfName || '', gender: calf.gender, adultType, adultId: adult._id, forced: !!forced }, community: calf.community || null }); } }
        await t.save('calf.graduate', `Graduated ${nameOf('calf', calf)} to ${adultType}`, { link:`/profile/${adultType}/${adult._id}` });
        return res.json({ ok:true, adult: { id:String(adult._id), type: adultType } });
    }catch(err){ console.error('Manual graduation error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Unified profile navigation: previous/next across all cattle sorted by label (name/number) then type
app.get('/profile/nav/:type/:id', async (req,res)=>{
    try {
        const { type, id } = req.params;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid id' });
        let list = [];
        if (type === 'cow') {
            list = (await Cow.find({ ...communityFilter, $or: [inHerd, { _id: id }] }).lean()).map(c=> ({ id:String(c._id), label:(c.cowName || c.cowNumber || '').trim() || `Cow ${String(c._id).slice(-4)}` }));
        } else if (type === 'bull') {
            // Fetch current bull to determine grouping (herd vs insemination)
            const currentBull = await Bull.findOne({ _id: id, ...communityFilter }).lean();
            if (!currentBull) return res.status(404).json({ error:'Bull not found' });
            const isInsemination = !!currentBull.isInsemination;
            // Filter bulls based on current bull category. For herd bulls (isInsemination=false) also include legacy documents where field is missing.
            const filter = isInsemination 
                ? { ...communityFilter, isInsemination: true } 
                : { ...communityFilter, $or: [ { isInsemination: false }, { isInsemination: { $exists: false } } ] };
            list = (await Bull.find(filter).lean()).filter(b=> isInHerd(b) || String(b._id)===id).map(b=> ({ id:String(b._id), label:(b.bullName || b.bullNumber || '').trim() || `Bull ${String(b._id).slice(-4)}` }));
        } else if (type === 'calf') {
            list = (await Calf.find({ ...communityFilter, $or: [currentCalf, { _id: id }] }).lean()).map(k=> ({ id:String(k._id), label:(k.calfName || '').trim() || `Calf ${String(k._id).slice(-4)}` }));
        } else {
            return res.status(400).json({ error:'Invalid type' });
        }
        list.sort((a,b)=>{ const la=a.label.toLowerCase(); const lb=b.label.toLowerCase(); if(la<lb) return -1; if(la>lb) return 1; return 0; });
        const idx = list.findIndex(x=> x.id===id);
        if(idx === -1) return res.status(404).json({ error:'Item not found in navigation list' });
        const prev = idx>0 ? { type, id:list[idx-1].id, label:list[idx-1].label } : null;
        const next = idx<list.length-1 ? { type, id:list[idx+1].id, label:list[idx+1].label } : null;
        return res.json({ previous: prev, next });
    } catch(err){
        console.error('Profile nav error:', err);
        res.status(500).json({ error:'Internal Server Error' });
    }
});

// Lightweight API for a single cow profile including computed pregnancy state
app.get('/cow-profile', async (req, res) => {
    try {
        const { id } = req.query;
        if (!id) return res.status(400).json({ error: 'Missing id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        if (!cow) return res.status(404).json({ error: 'Cow not found' });
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        const records = await Insemination.find({ cowId: id, ...communityFilter }).sort({ date: -1 }).lean();
        const repro = buildPregnancyInfo(cow, settings, records);
        res.json({ cow, reproduction: repro, override: !!req.session.cowOverride });
    } catch (err) {
        console.error('Error generating cow profile:', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Override login/logout routes
// Override status & login helpers
app.get('/override/status', (req,res)=>{
    return res.json({ override: !!req.session.cowOverride });
});
app.post('/override/login', async (req, res) => {
    const { password } = req.body;
    // The password comes from .env only. If none is set, a farm admin unlocks with their own login password.
    const configured = process.env.COW_OVERRIDE_PASSWORD;
    const expected = configured && configured !== 'override123' ? configured : null;
    const key = `override:${req.user._id}`;

    if (!password || typeof password !== 'string') return res.status(400).json({ error: 'Password required' });
    if (limit.blocked(key)) return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.', override: false });

    let ok = false;
    if (expected) {
        const h = v => crypto.createHash('sha256').update(v).digest();
        ok = crypto.timingSafeEqual(h(password), h(expected));
    } else if (canManage(req)) {
        const me = await require('./models/user').findById(req.user._id);
        ok = !!me && await me.comparePassword(password);
    }
    if (ok) {
        limit.clear(key);
        req.session.cowOverride = true;
        return res.json({ ok: true, override: true });
    }
    limit.fail(key);
    return res.status(401).json({ error: expected ? 'Invalid password' : 'Invalid password. No override password is set on the server, so a farm admin must use their own login password.', override: false });
});

app.post('/override/logout', (req,res)=>{
    req.session.cowOverride = false;
    console.log('[override] Logged out');
    return res.json({ ok:true, override:false });
});

// Create new insemination attempt for a cow
app.post('/cow/:id/insemination', async (req,res)=>{
    try {
        const { id } = req.params; const { date, notes, forced } = req.body;
        if (forced && !req.session.cowOverride) return res.status(403).json({ error:'Override required for forced attempt' });
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: 'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const [cow, settings] = await Promise.all([
            Cow.findOne({ _id: id, ...communityFilter }).lean(),
            cattleSettings.loadSettings(req, communityFilter),
        ]);
        if(!cow) return res.status(404).json({ error:'Cow not found' });
        const d = date ? new Date(date) : new Date();
        if (isNaN(d.getTime())) return res.status(400).json({ error:'Invalid date' });
        const postpartumStartDays = settings?.postpartumInseminationStartDays ?? 60;
        if (!forced && cow.lastCalving){
            const earliest = new Date(cow.lastCalving); earliest.setDate(earliest.getDate() + postpartumStartDays);
            if (d < earliest) return res.status(400).json({ error:'Too early after last calving', code:'postpartum_window', earliest });
        }
        if (!isInHerd(cow)) return res.status(409).json({ error:'This cow is no longer in the herd' });
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const attempt = await Insemination.create({ cowId: id, date: d, confirmedPregnant: false, notes: notes||'', forced: !!forced, community: req.communityId || null });
        await logAudit({ cowId:id, inseminationId: attempt._id, action: forced? 'insemination.forced':'insemination.add', actor: (forced && req.session.cowOverride)? 'override':'user', payload:{ date:d, notes: notes||'' }, community: req.communityId || null });
        await t.save('insemination.add', `Added ${forced? 'a forced ':'an '}insemination for ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.status(201).json(attempt);
    } catch(err){ console.error('Add insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Update notes (override required)
app.post('/cow/:id/insemination/:inseminationId/notes', async (req,res)=>{
// Disabled auto-graduation; graduation is manual via UI
});

// Confirm pregnancy on an existing insemination attempt
app.post('/cow/:id/insemination/:inseminationId/confirm', async (req,res)=>{
    try {
        const { id, inseminationId } = req.params;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(inseminationId)) return res.status(400).json({ error:'Invalid id format' });
        const doc = await Insemination.findOne({ _id: inseminationId, cowId: id, ...communityFilter }).lean();
        if(!doc) return res.status(404).json({ error:'Insemination attempt not found' });
        const interval = settings?.inseminationIntervalDays ?? 90; const checkDate = new Date(doc.date); checkDate.setDate(checkDate.getDate()+interval);
        if (new Date() < checkDate && !req.session.cowOverride) return res.status(403).json({ error:'Override required until pregnancy check date' });
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const attempt = await Insemination.findOneAndUpdate({ _id: inseminationId, cowId: id, ...communityFilter }, { confirmedPregnant: true, failed: false }, { returnDocument: 'after' }).lean();
        await logAudit({ cowId:id, inseminationId, action:'insemination.confirm', actor: req.session.cowOverride? 'override':'user', payload:{ date: attempt.date }, community: req.communityId || null });
        await t.save('insemination.confirm', `Confirmed pregnancy of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json(attempt);
    } catch(err){ console.error('Confirm insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Undo pregnancy confirmation (revert to pending status)
app.post('/cow/:id/insemination/:inseminationId/unconfirm', async (req,res)=>{
    try {
        const { id, inseminationId } = req.params;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(inseminationId)) return res.status(400).json({ error:'Invalid id format' });
        const doc = await Insemination.findOne({ _id: inseminationId, cowId: id, ...communityFilter }).lean();
        if(!doc) return res.status(404).json({ error:'Insemination attempt not found' });
        const interval = settings?.inseminationIntervalDays ?? 90; const checkDate = new Date(doc.date); checkDate.setDate(checkDate.getDate()+interval);
        if (new Date() < checkDate && !req.session.cowOverride) return res.status(403).json({ error:'Override required until pregnancy check date' });
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const attempt = await Insemination.findOneAndUpdate({ _id: inseminationId, cowId: id, ...communityFilter }, { confirmedPregnant: false, failed: false }, { returnDocument: 'after' }).lean();
        await logAudit({ cowId:id, inseminationId, action:'insemination.unconfirm', actor: req.session.cowOverride? 'override':'user', payload:{ date: attempt.date }, community: req.communityId || null });
        await t.save('insemination.unconfirm', `Unconfirmed pregnancy of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json(attempt);
    } catch(err){ console.error('Unconfirm insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Mark insemination attempt as failed (not pregnant after evaluation window)
app.post('/cow/:id/insemination/:inseminationId/fail', async (req,res)=>{
    try {
        const { id, inseminationId } = req.params;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const settings = await cattleSettings.loadSettings(req, communityFilter);
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(inseminationId)) return res.status(400).json({ error:'Invalid id format' });
        const doc = await Insemination.findOne({ _id: inseminationId, cowId: id, ...communityFilter }).lean();
        if(!doc) return res.status(404).json({ error:'Insemination attempt not found' });
        const interval = settings?.inseminationIntervalDays ?? 90; const checkDate = new Date(doc.date); checkDate.setDate(checkDate.getDate()+interval);
        if (new Date() < checkDate && !req.session.cowOverride) return res.status(403).json({ error:'Override required until pregnancy check date' });
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const attempt = await Insemination.findOneAndUpdate({ _id: inseminationId, cowId: id, ...communityFilter }, { failed: true, confirmedPregnant: false }, { returnDocument: 'after' }).lean();
        await logAudit({ cowId:id, inseminationId, action:'insemination.fail', actor: req.session.cowOverride? 'override':'user', payload:{ date: attempt.date }, community: req.communityId || null });
        await t.save('insemination.fail', `Marked insemination failed for ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json(attempt);
    } catch(err){ console.error('Fail insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Record actual calving date (sets cow.lastCalving) ending the pregnancy cycle
app.post('/cow/:id/calving', async (req,res)=>{
    try {
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id } = req.params; const { date, birthDate, notes, calfName, calfBreed, gender, status, motherCowNumber, sireBullNumber, calfGeneralNotes } = req.body;
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const d = date ? new Date(date) : new Date();
        if (isNaN(d.getTime())) return res.status(400).json({ error:'Invalid date' });
        const farm = getCommunityFilter(req);
        const t = await track(req, [[Cow, { _id: id, ...farm }], [Calf, farm], [Audit, { cowId: id }]]);
        const prev = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const updated = await Cow.findOneAndUpdate({ _id: id, ...communityFilter }, { lastCalving: d }, { returnDocument: 'after' }).lean();
        if(!updated) return res.status(404).json({ error:'Cow not found' });
        // Create calf profile from birth data if gender is provided
        let calf = null;
        if(gender && ['male','female'].includes(String(gender).toLowerCase())){
            // If explicit birthDate provided, use it; else default to calving date
            let bd = d;
            if (birthDate) { const bdTry = new Date(birthDate); if(!isNaN(bdTry.getTime())) bd = bdTry; }
            const calfDoc = {
                calfName: calfName || 'Unnamed Calf',
                calfBreed: calfBreed || (updated.race || 'Unknown'),
                birthDate: bd,
                gender: String(gender).toLowerCase(),
                status: status && ['alive','miscarriage','died'].includes(String(status)) ? String(status) : 'alive',
                notes: notes || '',
                profileImageUrl: '',
                motherCowNumber: updated.cowNumber || '',
                motherCowName: updated.cowName || '',
                motherCowBreed: updated.race || '',
                sireBullNumber: '',
                sireBullName: '',
                sireBullBreed: '',
                community: req.communityId || null
            };
            // Override mother if a number was passed
            if (motherCowNumber){
                const m = await Cow.findOne({ cowNumber: motherCowNumber, ...communityFilter }).lean();
                if (m){ calfDoc.motherCowNumber = m.cowNumber || calfDoc.motherCowNumber; calfDoc.motherCowName = m.cowName || calfDoc.motherCowName; calfDoc.motherCowBreed = m.race || calfDoc.motherCowBreed; }
                else { calfDoc.motherCowNumber = motherCowNumber; }
            }
            // Sire by number if provided
            if (sireBullNumber){
                const b = await Bull.findOne({ bullNumber: sireBullNumber, ...communityFilter }).lean();
                if (b){ calfDoc.sireBullNumber = b.bullNumber || ''; calfDoc.sireBullName = b.bullName || ''; calfDoc.sireBullBreed = b.race || ''; }
                else { calfDoc.sireBullNumber = sireBullNumber; }
            }
            calf = await Calf.create(calfDoc);
            // If separate general calf notes provided, append to calf.notes with delimiter
            if (calfGeneralNotes){
                const merged = [calf.notes || '', calfGeneralNotes].filter(Boolean).join('\n');
                calf = await Calf.findByIdAndUpdate(calf._id, { notes: merged }, { returnDocument: 'after' }).lean();
            }
        }
        const audit = await Audit.create({ cowId:id, action:'cow.calving.set', actor:'override', payload:{ from: prev?.lastCalving || null, to: d, notes: notes||'', calfId: calf? calf._id : null, ...(!calf && ['died','miscarriage'].includes(status) ? { outcome: status } : {}) }, community: req.communityId || null });
        await t.save('calving.set', calf ? `Recorded calving of ${nameOf('cow', updated)} and calf ${nameOf('calf', calf)}` : `Set last calving of ${nameOf('cow', updated)}`, { link:`/profile/cow/${id}` });
        res.json({ cow: updated, auditId: audit._id, calf: calf });
    } catch(err){ console.error('Calving record error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Create calf (general creation form with auto-fill by numbers)
app.post('/calf', async (req,res)=>{
    try{
        const { calfName, calfBreed, birthDate, gender, notes, motherCowNumber, sireBullNumber, status } = req.body;
        if(!calfName || !calfBreed || !birthDate || !gender){ return res.status(400).json({ error:'Missing required fields', required:['calfName','calfBreed','birthDate','gender'] }); }
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const d = new Date(birthDate); if(isNaN(d.getTime())) return res.status(400).json({ error:'Invalid birthDate' });
        const doc = { calfName, calfBreed, birthDate:d, gender:String(gender).toLowerCase(), status: status && ['alive','miscarriage','died'].includes(String(status)) ? String(status) : 'alive', notes: notes||'', community: req.communityId || null };
        if(motherCowNumber){ const m = await Cow.findOne({ cowNumber: motherCowNumber, ...communityFilter }).lean(); if(m){ doc.motherCowNumber = m.cowNumber||''; doc.motherCowName=m.cowName||''; doc.motherCowBreed=m.race||''; } else { doc.motherCowNumber = motherCowNumber; } }
        if(sireBullNumber){ const b = await Bull.findOne({ bullNumber: sireBullNumber, ...communityFilter }).lean(); if(b){ doc.sireBullNumber=b.bullNumber||''; doc.sireBullName=b.bullName||''; doc.sireBullBreed=b.race||''; } else { doc.sireBullNumber = sireBullNumber; } }
        const t = await track(req, [[Calf, communityFilter]]);
        const calf = await Calf.create(doc);
        await t.save('calf.add', `Added calf ${nameOf('calf', calf)}`, { link:`/profile/calf/${calf._id}` });
        res.json({ ok:true, calf });
    } catch(err){ console.error('Create calf error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Lookup endpoints for auto-fill
app.get('/lookup/cow/:number', async (req,res)=>{
    try{
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const m = await Cow.findOne({ cowNumber: req.params.number, ...communityFilter }).lean(); if(!m) return res.status(404).json({ error:'Cow not found' }); res.json({ cow:m });
    }catch(err){ res.status(500).json({ error:'Internal Server Error' }); }
});
app.get('/lookup/bull/:number', async (req,res)=>{
    try{
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const b = await Bull.findOne({ bullNumber: req.params.number, ...communityFilter }).lean(); if(!b) return res.status(404).json({ error:'Bull not found' }); res.json({ bull:b });
    }catch(err){ res.status(500).json({ error:'Internal Server Error' }); }
});

// Clear calving date (admin action)
app.delete('/cow/:id/calving', async (req,res)=>{
    try {
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const t = await track(req, [[Cow, { _id: id, ...communityFilter }], [Audit, { cowId: id }]]);
        const prev = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const updated = await Cow.findOneAndUpdate({ _id: id, ...communityFilter }, { $unset: { lastCalving: 1 } }, { returnDocument: 'after' }).lean();
        if(!updated) return res.status(404).json({ error:'Cow not found' });
        const audit = await Audit.create({ cowId:id, action:'cow.calving.clear', actor:'override', payload:{ from: prev?.lastCalving || null }, community: req.communityId || null });
        await t.save('calving.clear', `Cleared last calving of ${nameOf('cow', updated)}`, { link:`/profile/cow/${id}` });
        res.json({ cow: updated, auditId: audit._id });
    } catch(err){ console.error('Clear calving date error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Delete an insemination attempt (admin action)
app.delete('/cow/:id/insemination/:inseminationId', async (req,res)=>{
    try {
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id, inseminationId } = req.params;
        if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(inseminationId)) return res.status(400).json({ error:'Invalid id format' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // Ensure we only ever delete the latest attempt for safety/history retention
        const latest = await Insemination.findOne({ cowId:id, ...communityFilter }).sort({ date:-1, _id:-1 }).lean();
        if(!latest) return res.status(404).json({ error:'No attempts recorded' });
        if(String(latest._id) !== String(inseminationId)) return res.status(400).json({ error:'Only latest attempt may be deleted' });
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const attempt = await Insemination.findOneAndDelete({ _id: latest._id, cowId: id, ...communityFilter }).lean();
        if(!attempt) return res.status(404).json({ error:'Insemination attempt not found' });
        await logAudit({ cowId:id, inseminationId: attempt._id, action:'insemination.delete', actor:'override', payload:{ snapshot: attempt }, community: req.communityId || null });
        await t.save('insemination.delete', `Deleted latest insemination of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json({ ok: true, deletedId: attempt._id });
    } catch(err){ console.error('Delete insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Clear all insemination attempts for a cow (admin action)
app.delete('/cow/:id/inseminations', async (req,res)=>{
    try{
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id } = req.params;
        if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const attempts = await Insemination.find({ cowId:id, ...communityFilter }).lean();
        if(!attempts.length) return res.json({ ok:true, deleted:0 });
        const ids = attempts.map(a=> a._id);
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        await Insemination.deleteMany({ cowId:id, ...communityFilter });
        const audit = await Audit.create({ cowId:id, action:'insemination.clearAll', actor:'override', payload:{ count: attempts.length, ids, snapshots: attempts }, community: req.communityId || null });
        await t.save('insemination.clearAll', `Cleared ${attempts.length} inseminations of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json({ ok:true, deleted: attempts.length, auditId: audit._id });
    }catch(err){ console.error('Clear all inseminations error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Audit endpoints
app.get('/cow/:id/audit', async (req,res)=>{
    try{
        const { id } = req.params; if(!mongoose.isValidObjectId(id)) return res.status(400).json({ error:'Invalid cow id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const items = await Audit.find({ cowId:id, ...communityFilter }).sort({ createdAt:-1 }).limit(50).lean();
        res.json({ items });
    } catch(err){ console.error('Audit list error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

app.post('/cow/:id/insemination/restore/:auditId', async (req,res)=>{
    try{
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id, auditId } = req.params;
        if(!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(auditId)) return res.status(400).json({ error:'Invalid id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // Verify cow belongs to community
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        if (!cow) return res.status(404).json({ error:'Cow not found' });
        const a = await Audit.findOne({ _id: auditId, ...communityFilter }).lean(); if(!a || a.action!=='insemination.delete' || !a.payload || !a.payload.snapshot) return res.status(404).json({ error:'Restore snapshot not found' });
        const snap = a.payload.snapshot;
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        const restored = await Insemination.create({ cowId:id, date:snap.date, confirmedPregnant: !!snap.confirmedPregnant, failed: !!snap.failed, forced: !!snap.forced, notes: snap.notes||'', community: cow.community });
        await logAudit({ cowId:id, inseminationId: restored._id, action:'insemination.restore', actor:'override', payload:{ fromAudit:a._id }, community: cow.community });
        await t.save('insemination.restore', `Restored an insemination of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json({ ok:true, attempt: restored });
    } catch(err){ console.error('Restore insemination error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Restore calving state from audit (undo set/clear)
app.post('/cow/:id/calving/restore/:auditId', async (req,res)=>{
    try{
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id, auditId } = req.params;
        if(!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(auditId)) return res.status(400).json({ error:'Invalid id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // Verify cow belongs to community
        const cow = await Cow.findOne({ _id: id, ...communityFilter });
        if (!cow) return res.status(404).json({ error:'Cow not found' });
        const a = await Audit.findOne({ _id: auditId, ...communityFilter }).lean();
        if(!a || !['cow.calving.set','cow.calving.clear'].includes(a.action) || !a.payload) return res.status(404).json({ error:'Calving audit not found' });
        const t = await track(req, [[Cow, { _id: id, ...communityFilter }], [Audit, { cowId: id }]]);
        const prev = a.payload.from || null;
        let updated;
        if(prev){ cow.lastCalving = new Date(prev); updated = await cow.save(); }
        else { cow.lastCalving = undefined; updated = await cow.save(); }
        await logAudit({ cowId:id, action:'cow.calving.restore', actor:'override', payload:{ fromAudit:a._id }, community: cow.community });
        await t.save('calving.restore', `Restored last calving of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json({ ok:true, cow: updated });
    } catch(err){ console.error('Restore calving error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Restore all inseminations from clearAll audit
app.post('/cow/:id/inseminations/restore/:auditId', async (req,res)=>{
    try{
        if(!req.session.cowOverride) return res.status(403).json({ error:'Override required' });
        const { id, auditId } = req.params;
        if(!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(auditId)) return res.status(400).json({ error:'Invalid id' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        // Verify cow belongs to community
        const cow = await Cow.findOne({ _id: id, ...communityFilter }).lean();
        if (!cow) return res.status(404).json({ error:'Cow not found' });
        const a = await Audit.findOne({ _id: auditId, ...communityFilter }).lean();
        if(!a || a.action!=='insemination.clearAll' || !a.payload || !Array.isArray(a.payload.snapshots)) return res.status(404).json({ error:'Restore snapshots not found' });
        const snaps = a.payload.snapshots;
        if(!snaps.length) return res.json({ ok:true, restored:0, total:0, missing:0 });
        const existing = await Insemination.find({ cowId:id, ...communityFilter }).lean();
        const existingByKey = new Set(existing.map(e=> new Date(e.date).toISOString().slice(0,10)+'|'+(e.notes||''))); // match on date+notes
        const toCreate = snaps.filter(s=>{
            const key = new Date(s.date).toISOString().slice(0,10)+'|'+(s.notes||'');
            return !existingByKey.has(key);
        }).map(s=> ({ cowId:id, date:s.date, confirmedPregnant: !!s.confirmedPregnant, failed: !!s.failed, forced: !!s.forced, notes: s.notes||'', community: cow.community }));
        const t = await track(req, [[Insemination, { cowId: id }], [Audit, { cowId: id }]]);
        let created = [];
        if(toCreate.length){ created = await Insemination.insertMany(toCreate); }
        await logAudit({ cowId:id, action:'insemination.restoreAll', actor:'override', payload:{ fromAudit:a._id, createdCount: created.length }, community: cow.community });
        await t.save('insemination.restoreAll', `Restored ${created.length} inseminations of ${nameOf('cow', cow)}`, { link:`/profile/cow/${id}` });
        res.json({ ok:true, restored: created.length, total: snaps.length, missing: Math.max(0, snaps.length - (existing.length + created.length)) });
    } catch(err){ console.error('Restore all inseminations error:', err); res.status(500).json({ error:'Internal Server Error' }); }
});

// Lineage API: return parents and offspring for cows/bulls; parents for calves
// Family tree of one animal: all generations and relatives (see lib/family.js)
app.get('/lineage/:type/:id', async (req, res) => {
    try {
        const { type, id } = req.params;
        if (!['cow', 'bull', 'calf'].includes(type) || !mongoose.isValidObjectId(id)) return res.status(400).json({ error: 'Unknown animal' });
        const family = await buildFamily({ Cow, Bull, Calf }, getCommunityFilter(req), type, id);
        if (!family) return res.status(404).json({ error: 'Animal not found' });
        res.json(family);
    } catch (err) { console.error('Family tree error:', err); res.status(500).json({ error: 'Internal Server Error' }); }
});

// Route to add cattle
app.post('/add-cattle', async (req, res) => {
    try {
        const { type } = req.body;

        if (!type) {
            return res.status(400).json({ error: 'Cattle type is required' });
        }

        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);

        // Helpers for cross-collection uniqueness (within community)
        const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const notMe = {};
        const nameTaken = async (name) => {
            if (!name) return false;
            const rx = new RegExp('^' + escapeRegExp(name) + '$', 'i');
            const [c1, c2, c3] = await Promise.all([
                Cow.findOne({ cowName: rx, ...communityFilter }).lean(),
                Calf.findOne({ calfName: rx, graduated: { $ne: true }, ...notMe, ...communityFilter }).lean(),
                Bull.findOne({ bullName: rx, ...communityFilter }).lean(),
            ]);
            return !!(c1 || c2 || c3);
        };
        const numberTaken = async (num) => {
            if (!num) return false;
            const rx = new RegExp('^' + escapeRegExp(num) + '$', 'i');
            const [c, b] = await Promise.all([
                Cow.findOne({ cowNumber: rx, ...communityFilter }).lean(),
                Bull.findOne({ bullNumber: rx, ...communityFilter }).lean(),
            ]);
            return !!(c || b);
        };

        let newEntry;

        // Helper to auto-populate parent info from numbers (within community)
        async function enrichFromNumbers(entry){
            // Mother (cow)
            if (entry.motherCowNumber && (!entry.motherCowName || !entry.motherCowBreed)){
                const mc = await Cow.findOne({ cowNumber: entry.motherCowNumber, ...communityFilter }).lean();
                if (mc){
                    entry.motherCowName = mc.cowName || entry.motherCowName;
                    entry.motherCowBreed = mc.race || entry.motherCowBreed;
                }
            }
            // Sire (bull)
            if (entry.sireBullNumber && (!entry.sireBullName || !entry.sireBullBreed)){
                const sb = await Bull.findOne({ bullNumber: entry.sireBullNumber, ...communityFilter }).lean();
                if (sb){
                    entry.sireBullName = sb.bullName || entry.sireBullName;
                    entry.sireBullBreed = sb.race || entry.sireBullBreed;
                }
            }
        }

        // Validate parent references by type (within community)
        async function validateParentLinks(payload){
            if (payload.motherCowNumber){
                const mc = await Cow.findOne({ cowNumber: payload.motherCowNumber, ...communityFilter }).lean();
                if (!mc) return `Mother cow number ${payload.motherCowNumber} not found`;
            }
            if (payload.sireBullNumber){
                const sb = await Bull.findOne({ bullNumber: payload.sireBullNumber, ...communityFilter }).lean();
                if (!sb) return `Sire bull number ${payload.sireBullNumber} not found`;
            }
            return null;
        }

        if (type === 'cow') {
            // Cross-collection uniqueness checks
            if (await numberTaken(req.body.registeringNumber)) {
                return res.status(409).json({ error: 'Number already in use by another animal' });
            }
            if (await nameTaken(req.body.registeringName)) {
                return res.status(409).json({ error: 'Name already in use by another animal' });
            }
            const parentError = await validateParentLinks(req.body);
            if (parentError) return res.status(400).json({ error: parentError });
            newEntry = new Cow({
                cowNumber: req.body.registeringNumber,
                cowName: req.body.registeringName,
                race: req.body.registeringRace,
                dob: req.body.dob,
                lastCalving: req.body.lastCalving,
                notes: req.body.notes,
                motherCowNumber: req.body.motherCowNumber,
                motherCowName: req.body.motherCowName,
                motherCowBreed: req.body.motherCowBreed,
                sireBullNumber: req.body.sireBullNumber,
                sireBullName: req.body.sireBullName,
                sireBullBreed: req.body.sireBullBreed,
                community: req.communityId || null
            });
            await enrichFromNumbers(newEntry);
        } else if (type === 'calf') {
            // Validate gender
            const gender = req.body.gender;
            if (!['male','female'].includes(gender)) {
                return res.status(400).json({ error: 'Calf gender must be male or female' });
            }
            if (await nameTaken(req.body.calfName)) {
                return res.status(409).json({ error: 'Name already in use by another animal' });
            }
            const parentError = await validateParentLinks(req.body);
            if (parentError) return res.status(400).json({ error: parentError });
            newEntry = new Calf({
                calfName: req.body.calfName,
                calfBreed: req.body.calfBreed,
                birthDate: req.body.birthDate,
                gender,
                notes: req.body.notes,
                motherCowNumber: req.body.motherCowNumber,
                motherCowName: req.body.motherCowName,
                motherCowBreed: req.body.motherCowBreed,
                sireBullNumber: req.body.sireBullNumber,
                sireBullName: req.body.sireBullName,
                sireBullBreed: req.body.sireBullBreed,
                community: req.communityId || null
            });
            await enrichFromNumbers(newEntry);
        } else if (type === 'bull') {
            if (await numberTaken(req.body.registeringNumber)) {
                return res.status(409).json({ error: 'Number already in use by another animal' });
            }
            if (await nameTaken(req.body.registeringName)) {
                return res.status(409).json({ error: 'Name already in use by another animal' });
            }
            const isInsemination = String(req.body.isInsemination || '').toLowerCase() === 'true' || req.body.isInsemination === true;
            const bullPayload = {
                bullNumber: req.body.registeringNumber,
                bullName: req.body.registeringName,
                race: req.body.registeringRace,
                dob: req.body.dob,
                notes: req.body.notes,
                isInsemination,
                community: req.communityId || null
            };
            if (!isInsemination){
                const parentError = await validateParentLinks(req.body);
                if (parentError) return res.status(400).json({ error: parentError });
                bullPayload.motherCowNumber = req.body.motherCowNumber;
                bullPayload.motherCowName = req.body.motherCowName;
                bullPayload.motherCowBreed = req.body.motherCowBreed;
                bullPayload.sireBullNumber = req.body.sireBullNumber;
                bullPayload.sireBullName = req.body.sireBullName;
                bullPayload.sireBullBreed = req.body.sireBullBreed;
            }
            newEntry = new Bull(bullPayload);
            if (!isInsemination) await enrichFromNumbers(newEntry);
        } else {
            return res.status(400).json({ error: 'Invalid cattle type' });
        }

        const Model = { cow: Cow, calf: Calf, bull: Bull }[type];
        const t = await track(req, [[Model, { _id: newEntry._id }]]);
        await newEntry.save();
        await t.save(`${type}.add`, `Added ${type} ${nameOf(type, newEntry)}`, { link:`/profile/${type}/${newEntry._id}` });
        res.status(201).json(newEntry); // Return the saved entry
    } catch (err) {
        console.error('Error adding cattle:', err);
        res.status(500).json({ error: 'An error occurred while adding cattle' });
    }
});

// Add routes for editing and deleting entries
app.post('/edit-cattle', async (req, res) => {
    try {
        const { id, type, updates } = req.body;

        if (!id || !type || !updates) {
            return res.status(400).send('Invalid request');
        }

        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);

        // Helpers (within community)
        const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nameTakenExcept = async (name, excludeId) => {
            if (!name) return false;
            const rx = new RegExp('^' + escapeRegExp(name) + '$', 'i');
            const notMe = { _id: { $ne: excludeId } };
            const [c1, c2, c3] = await Promise.all([
                Cow.findOne({ cowName: rx, ...notMe, ...communityFilter }).lean(),
                Calf.findOne({ calfName: rx, graduated: { $ne: true }, ...notMe, ...communityFilter }).lean(),
                Bull.findOne({ bullName: rx, ...notMe, ...communityFilter }).lean(),
            ]);
            const found = c1 || c2 || c3;
            return found && String(found._id) !== String(excludeId);
        };
        const numberTakenExcept = async (num, excludeId) => {
            if (!num) return false;
            const rx = new RegExp('^' + escapeRegExp(num) + '$', 'i');
            const notMe = { _id: { $ne: excludeId } };
            const [c, b] = await Promise.all([
                Cow.findOne({ cowNumber: rx, ...notMe, ...communityFilter }).lean(),
                Bull.findOne({ bullNumber: rx, ...notMe, ...communityFilter }).lean(),
            ]);
            const found = c || b;
            return found && String(found._id) !== String(excludeId);
        };

        let model;
        let mapped = {};
        if (type === 'cow') {
            model = Cow;
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringNumber')) {
                if (await numberTakenExcept(updates.registeringNumber, id)) {
                    return res.status(409).send('Number already in use by another animal');
                }
                mapped.cowNumber = updates.registeringNumber;
            }
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringName')) {
                if (await nameTakenExcept(updates.registeringName, id)) {
                    return res.status(409).send('Name already in use by another animal');
                }
                mapped.cowName = updates.registeringName;
            }
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringRace')) mapped.race = updates.registeringRace;
            ['dob','lastCalving','notes','motherCowNumber','motherCowName','motherCowBreed','sireBullNumber','sireBullName','sireBullBreed'].forEach(k=>{
                if (Object.prototype.hasOwnProperty.call(updates, k)) mapped[k] = updates[k];
            });
        } else if (type === 'calf') {
            model = Calf;
            if (Object.prototype.hasOwnProperty.call(updates, 'calfName')) {
                if (await nameTakenExcept(updates.calfName, id)) {
                    return res.status(409).send('Name already in use by another animal');
                }
            }
            // Only real calf fields may be edited (never the farm it belongs to, for example)
            ['calfName','calfBreed','birthDate','gender','notes','motherCowNumber','motherCowName','motherCowBreed','sireBullNumber','sireBullName','sireBullBreed'].forEach(k=>{
                if (Object.prototype.hasOwnProperty.call(updates, k)) mapped[k] = updates[k];
            });
            if (mapped.gender && !['male','female'].includes(mapped.gender)) return res.status(400).send('Calf gender must be male or female');
        } else if (type === 'bull') {
            model = Bull;
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringNumber')) {
                if (await numberTakenExcept(updates.registeringNumber, id)) {
                    return res.status(409).send('Number already in use by another animal');
                }
                mapped.bullNumber = updates.registeringNumber;
            }
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringName')) {
                if (await nameTakenExcept(updates.registeringName, id)) {
                    return res.status(409).send('Name already in use by another animal');
                }
                mapped.bullName = updates.registeringName;
            }
            if (Object.prototype.hasOwnProperty.call(updates, 'registeringRace')) mapped.race = updates.registeringRace;
            if (Object.prototype.hasOwnProperty.call(updates, 'isInsemination')) {
                mapped.isInsemination = (String(updates.isInsemination).toLowerCase() === 'true' || updates.isInsemination === true);
                // If converting to insemination, strip parent references
                if (mapped.isInsemination) {
                    mapped.motherCowNumber = '';
                    mapped.motherCowName = '';
                    mapped.motherCowBreed = '';
                    mapped.sireBullNumber = '';
                    mapped.sireBullName = '';
                    mapped.sireBullBreed = '';
                }
            }
            ['dob','notes','motherCowNumber','motherCowName','motherCowBreed','sireBullNumber','sireBullName','sireBullBreed'].forEach(k=>{
                if (Object.prototype.hasOwnProperty.call(updates, k)) mapped[k] = updates[k];
            });
        } else {
            return res.status(400).send('Invalid cattle type');
        }

        // Auto-enrich parent fields on edits if only numbers supplied (within community)
        async function enrichEdit(mappedObj){
            if (mappedObj.motherCowNumber && (!mappedObj.motherCowName || !mappedObj.motherCowBreed)){
                const mc = await Cow.findOne({ cowNumber: mappedObj.motherCowNumber, ...communityFilter }).lean();
                if (mc){ mappedObj.motherCowName = mc.cowName; mappedObj.motherCowBreed = mc.race; }
            }
            if (mappedObj.sireBullNumber && (!mappedObj.sireBullName || !mappedObj.sireBullBreed)){
                const sb = await Bull.findOne({ bullNumber: mappedObj.sireBullNumber, ...communityFilter }).lean();
                if (sb){ mappedObj.sireBullName = sb.bullName; mappedObj.sireBullBreed = sb.race; }
            }
        }
        // Validate parent links on edit when provided and not AI bull (within community)
        async function validateParentOnEdit(obj){
            if (obj.motherCowNumber !== undefined && obj.motherCowNumber) {
                const c = await Cow.findOne({ cowNumber: obj.motherCowNumber, ...communityFilter }).lean();
                if (!c) return `Mother cow number ${obj.motherCowNumber} not found`;
            }
            if (obj.sireBullNumber !== undefined && obj.sireBullNumber) {
                const b = await Bull.findOne({ bullNumber: obj.sireBullNumber, ...communityFilter }).lean();
                if (!b) return `Sire bull number ${obj.sireBullNumber} not found`;
            }
            return null;
        }
        const parentErr = await validateParentOnEdit(mapped);
        if (parentErr) return res.status(400).send(parentErr);

        await enrichEdit(mapped);
        const t = await track(req, [[model, { _id: id, ...communityFilter }]]);
        const updatedEntry = await model.findOneAndUpdate({ _id: id, ...communityFilter }, mapped, { returnDocument: 'after' });
        if (!updatedEntry) return res.status(404).send('Entry not found');
        await t.save(`${type}.edit`, `Edited ${nameOf(type, updatedEntry)}`, { link:`/profile/${type}/${id}` });
        res.status(200).json(updatedEntry);
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Lightweight parent lookup by number (returns name & breed) - within community
app.get('/lookup/:type/number/:num', async (req,res)=>{
    try {
        const { type, num } = req.params;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        let item;
        if (type === 'cow') item = await Cow.findOne({ cowNumber: num, ...communityFilter }).lean();
        else if (type === 'bull') item = await Bull.findOne({ bullNumber: num, ...communityFilter }).lean();
        else return res.status(400).json({ error:'Invalid type' });
        if (!item) return res.status(404).json({ error:'Not found' });
        return res.json({ id: item._id, number: type==='cow'?item.cowNumber:item.bullNumber, name: type==='cow'?item.cowName:item.bullName, breed: item.race, type, isInsemination: type==='bull' ? !!item.isInsemination : false });
    } catch(err){
        console.error('Lookup error:', err);
        res.status(500).json({ error:'Internal Server Error' });
    }
});

// Generic number lookup (detect type and presence for validation) - within community
app.get('/lookup/number/:num', async (req,res)=>{
    try{
        const num = req.params.num;
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        const [cow, bull] = await Promise.all([
            Cow.findOne({ cowNumber: num, ...communityFilter }).lean(),
            Bull.findOne({ bullNumber: num, ...communityFilter }).lean(),
        ]);
        if (!cow && !bull) return res.status(404).json({ exists:false });
        if (cow) return res.json({ exists:true, type:'cow', id:cow._id, number:cow.cowNumber, name:cow.cowName, breed:cow.race });
        return res.json({ exists:true, type:'bull', id:bull._id, number:bull.bullNumber, name:bull.bullName, breed:bull.race, isInsemination: !!bull.isInsemination });
    } catch(err){
        console.error('Number lookup error:', err);
        res.status(500).json({ error:'Internal Server Error' });
    }
});

app.post('/delete-cattle', async (req, res) => {
    try {
        const { id, type } = req.body;

        if (!id || !type) {
            return res.status(400).send('Invalid request');
        }

        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);

        let model;
        if (type === 'cow') model = Cow;
        else if (type === 'calf') model = Calf;
        else if (type === 'bull') model = Bull;
        else return res.status(400).send('Invalid cattle type');

        const t = await track(req, [[model, { _id: id, ...communityFilter }]]);
        const deleted = await model.findOneAndDelete({ _id: id, ...communityFilter });
        if (!deleted) return res.status(404).send('Entry not found');
        await t.save(`${type}.delete`, `Deleted ${type} ${nameOf(type, deleted)}`);
        res.status(200).send('Entry deleted successfully');
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Add route to fetch cattle data for editing - within community
app.get('/get-cattle', async (req, res) => {
    try {
        const { id, type } = req.query;
        if (!id || !type) return res.status(400).json({ error: 'Missing id or type' });
        // Apply community filter for data isolation
        const communityFilter = getCommunityFilter(req);
        let Model;
        if (type === 'cow') Model = Cow;
        else if (type === 'calf') Model = Calf;
        else if (type === 'bull') Model = Bull;
        else return res.status(400).json({ error: 'Invalid cattle type' });
        if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: 'Invalid id format' });
        const entry = await Model.findOne({ _id: id, ...communityFilter }).lean();
        if (!entry) return res.status(404).json({ error: 'Entry not found' });
        return res.json(entry);
    } catch (err) {
        console.error('GET /get-cattle error:', err);
        return res.status(500).json({ error: 'Server error' });
    }
});

// Verify database connection
app.get('/test-db', async (req, res) => {
    if (req.user.role !== 'SuperAdmin') return res.status(403).send('Not allowed');
    try {
        const testCow = await Cow.findOne();
        console.log('Database connection test: ok');
        res.status(200).send(testCow ? 'Database connection is active' : 'No data in database');
    } catch (err) {
        console.error('Database connection error:', err);
        res.status(500).send('Database connection error');
    }
});

// Start the server
app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});

module.exports = app;
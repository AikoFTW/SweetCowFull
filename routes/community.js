const express = require('express');
const router = express.Router();
const User = require('../models/user');
const Community = require('../models/community');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { isAuthenticated, isAdmin, loadUser } = require('../middleware/auth');
const { inHerd, currentCalf } = require('../lib/herd');
const backup = require('../lib/backup');
const cattleSettings = require('../lib/settings');
const { History, track } = require('../lib/history');
const { buildPregnancyInfo } = require('../lib/repro');

// Team changes are listed in the history; they are changed back from the Members page
const logOnly = (req, action, summary) => History.create({
    community: req.communityId, user: req.user._id, userName: `${req.user.firstName} ${req.user.lastName}`,
    action, summary, link: '/community/members', canUndo: false
}).catch(e => console.error('History error:', e));

// Apply middleware to all community routes
router.use(loadUser);
router.use(isAuthenticated);

/**
 * GET /community/dashboard - Community admin dashboard
 * Shows stats, member management, settings for the current community
 */
router.get('/dashboard', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId)
            .populate('owner', 'firstName lastName email')
            .lean();

        if (!community) {
            return res.status(404).render('error', {
                title: 'Not Found',
                message: 'Community not found.',
                error: { status: 404 }
            });
        }

        // Get all members of this community
        const members = await User.find({ 'memberships.community': community._id })
            .select('firstName lastName email memberships isActive lastLogin createdAt')
            .lean();

        // Add role info to members
        const membersWithRoles = members.map(m => {
            const membership = m.memberships.find(
                mem => mem.community.toString() === community._id.toString()
            );
            return {
                ...m,
                communityRole: membership ? membership.role : 'Member',
                joinedAt: membership ? membership.joinedAt : null
            };
        });

        // Get cattle counts for this community
        const Cow = mongoose.model('Cow');
        const Bull = mongoose.model('Bull');
        const Calf = mongoose.model('Calf');
        const Insemination = mongoose.model('Insemination');
        const Settings = mongoose.model('Settings');

        const [cowCount, bullCount, calfCount] = await Promise.all([
            Cow.countDocuments({ community: community._id, ...inHerd }),
            Bull.countDocuments({ community: community._id, ...inHerd, isInsemination: { $ne: true } }), // insemination bulls are only semen
            Calf.countDocuments({ community: community._id, ...currentCalf })
        ]);

        // Calculate gender distribution for calves
        const [maleCalves, femaleCalves] = await Promise.all([
            Calf.countDocuments({ community: community._id, gender: 'male', ...currentCalf }),
            Calf.countDocuments({ community: community._id, gender: 'female', ...currentCalf })
        ]);

        // Get settings for timing calculations
        const settings = await cattleSettings.loadSettings(req, { community: community._id });
        const calvingAlertDays = settings.calvingAlertBeforeDays;

        const now = new Date();

        // ========== NEEDS ATTENTION DATA ==========

        // 1. Cows needing insemination
        // Criteria: No confirmed pregnancy, and either:
        //   - No insemination attempts, OR
        //   - Last insemination was > inseminationIntervalDays ago and not confirmed
        const allCows = await Cow.find({ community: community._id, ...inHerd }).lean();
        const allInseminations = await Insemination.find({ community: community._id }).lean();
        
        // Group inseminations by cowId
        const insemByCow = {};
        allInseminations.forEach(ins => {
            const cowIdStr = ins.cowId.toString();
            if (!insemByCow[cowIdStr]) insemByCow[cowIdStr] = [];
            insemByCow[cowIdStr].push(ins);
        });

        const cowsNeedingInsemination = [];
        const cowsDueForCalving = [];

        for (const cow of allCows) {
            const cowIdStr = cow._id.toString();
            const insems = (insemByCow[cowIdStr] || []).sort((a, b) => new Date(b.date) - new Date(a.date));
            const lastInsem = insems[0];
            // Same calculation as the cow's own page, so both always agree
            const repro = buildPregnancyInfo(cow, settings, insems);
            
            if (repro.status === 'Pregnant') {
                const daysUntilDue = repro.daysUntilCalving;
                if (daysUntilDue <= calvingAlertDays) {
                    cowsDueForCalving.push({
                        ...cow,
                        dueDate: repro.estCalving,
                        daysUntilDue,
                        reason: daysUntilDue < 0 ? `Overdue by ${-daysUntilDue} days` : daysUntilDue === 0 ? 'Due today' : `Due in ${daysUntilDue} days`
                    });
                }
                continue; // Pregnant cows don't need insemination
            }
            
            const needsInsem = repro.canAddInseminationNow;
            const reason = lastInsem && lastInsem.failed ? 'Last attempt failed'
                : cow.lastCalving ? `${-repro.daysUntilLastCalving} days since calving`
                : 'No insemination history';
            
            if (needsInsem) {
                cowsNeedingInsemination.push({ ...cow, reason, lastInsemination: lastInsem });
            }
        }

        // 2. Calves ready for graduation (maturity)
        const [allCalves, doneTasks] = await Promise.all([
            Calf.find({ community: community._id, ...currentCalf }).lean(),
            mongoose.model('Confirmation').find({ community: community._id, entityType: 'calf', type: 'weaning', undone: { $ne: true } }).select('entityId').lean()
        ]);
        const weaned = new Set(doneTasks.map(c => c.entityId.toString()));
        
        const calvesReadyForGraduation = [];
        const calvesReadyForWeaning = [];

        for (const calf of allCalves) {
            if (!calf.birthDate || !calf.gender) continue;
            
            const birth = new Date(calf.birthDate);
            const ageInDays = Math.floor((now - birth) / (1000 * 60 * 60 * 24));
            // Real calendar months (30-day months made calves look older than they are)
            const ageInMonths = (now.getFullYear() - birth.getFullYear()) * 12 + now.getMonth() - birth.getMonth() - (now.getDate() < birth.getDate() ? 1 : 0);
            
            const maturityThreshold = calf.gender === 'female' ? settings.femaleMaturityMonths : settings.maleMaturityMonths;
            if (ageInMonths >= maturityThreshold) {
                calvesReadyForGraduation.push({
                    ...calf,
                    ageInMonths,
                    reason: `${ageInMonths} months old (threshold: ${maturityThreshold})`
                });
            }
            
            // Weaning: old enough and not confirmed as done yet
            const weaningThreshold = calf.gender === 'female' ? settings.femaleWeaningDays : settings.maleWeaningDays;
            if (ageInDays >= weaningThreshold && ageInMonths < maturityThreshold && !weaned.has(calf._id.toString())) {
                calvesReadyForWeaning.push({
                    ...calf,
                    ageInDays,
                    reason: `${ageInDays} days old (threshold: ${weaningThreshold})`
                });
            }
        }

        // 3. Bulls (for now just show inactive/old bulls - placeholder for future)
        const allBulls = await Bull.find({ community: community._id }).lean();

        res.render('community/dashboard', {
            title: `${community.name} - Dashboard`,
            community,
            members: membersWithRoles,
            stats: {
                totalCattle: cowCount + bullCount + calfCount,
                totalCows: cowCount,
                totalBulls: bullCount,
                totalCalves: calfCount,
                totalMembers: members.length,
                admins: membersWithRoles.filter(m => m.communityRole === 'Admin').length,
                maleCalves,
                femaleCalves
            },
            needsAttention: {
                cowsNeedingInsemination: cowsNeedingInsemination.slice(0, 20),
                cowsDueForCalving: cowsDueForCalving.slice(0, 20),
                calvesReadyForGraduation: calvesReadyForGraduation.slice(0, 20),
                calvesReadyForWeaning: calvesReadyForWeaning.slice(0, 20),
                counts: {
                    insemination: cowsNeedingInsemination.length,
                    calving: cowsDueForCalving.length,
                    graduation: calvesReadyForGraduation.length,
                    weaning: calvesReadyForWeaning.length
                }
            }
        });

    } catch (error) {
        console.error('Community dashboard error:', error);
        res.status(500).render('error', {
            title: 'Error',
            message: 'Failed to load community dashboard.',
            error: { status: 500 }
        });
    }
});

/**
 * GET /community/members - List community members
 */
router.get('/members', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId).lean();
        
        if (!community) {
            return res.status(404).render('error', {
                title: 'Not Found',
                message: 'Community not found.',
                error: { status: 404 }
            });
        }

        // Get all members of this community
        const members = await User.find({ 'memberships.community': community._id })
            .select('firstName lastName email memberships isActive lastLogin createdAt')
            .lean();

        // Add role info to members
        const membersWithRoles = members.map(m => {
            const membership = m.memberships.find(
                mem => mem.community.toString() === community._id.toString()
            );
            return {
                ...m,
                communityRole: membership ? membership.role : 'Member',
                joinedAt: membership ? membership.joinedAt : null
            };
        });

        res.render('community/members', {
            title: `${community.name} - Members`,
            community,
            members: membersWithRoles,
            success: req.query.success || null,
            error: req.query.error || null
        });

    } catch (error) {
        console.error('List members error:', error);
        res.status(500).render('error', {
            title: 'Error',
            message: 'Failed to load members.',
            error: { status: 500 }
        });
    }
});

/**
 * GET /community/members/create - Show create member form
 */
router.get('/members/create', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId).lean();

        res.render('community/member-form', {
            title: `Add Member - ${community.name}`,
            community,
            member: null,
            isNewUser: true,
            error: null
        });

    } catch (error) {
        console.error('Create member form error:', error);
        res.status(500).render('error', {
            title: 'Error',
            message: 'Failed to load form.',
            error: { status: 500 }
        });
    }
});

/**
 * POST /community/members/create - Create new member (and user if needed)
 */
router.post('/members/create', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId).lean();
        const { email, password, firstName, lastName, communityRole, existingUser } = req.body;

        // Validate required fields
        if (!email) {
            return res.render('community/member-form', {
                title: `Add Member - ${community.name}`,
                community,
                member: req.body,
                isNewUser: true,
                error: 'Email is required.'
            });
        }

        let user = await User.findOne({ email: email.toLowerCase() });

        if (existingUser === 'on' || existingUser === 'true') {
            // Adding existing user to community
            if (!user) {
                return res.render('community/member-form', {
                    title: `Add Member - ${community.name}`,
                    community,
                    member: req.body,
                    isNewUser: false,
                    error: 'No user found with that email address.'
                });
            }

            // Check if already a member
            const existingMembership = user.memberships.find(
                m => m.community.toString() === community._id.toString()
            );

            if (existingMembership) {
                return res.render('community/member-form', {
                    title: `Add Member - ${community.name}`,
                    community,
                    member: req.body,
                    isNewUser: false,
                    error: 'This user is already a member of this community.'
                });
            }
        } else {
            // Creating new user
            if (user) {
                return res.render('community/member-form', {
                    title: `Add Member - ${community.name}`,
                    community,
                    member: req.body,
                    isNewUser: true,
                    error: 'A user with this email already exists. Check "Add existing user" to add them.'
                });
            }

            if (!password || !firstName || !lastName) {
                return res.render('community/member-form', {
                    title: `Add Member - ${community.name}`,
                    community,
                    member: req.body,
                    isNewUser: true,
                    error: 'Password, first name, and last name are required for new users.'
                });
            }

            if (password.length < 8) {
                return res.render('community/member-form', {
                    title: `Add Member - ${community.name}`,
                    community,
                    member: req.body,
                    isNewUser: true,
                    error: 'Password must be at least 8 characters.'
                });
            }

            // Create new user
            user = new User({
                email: email.toLowerCase(),
                password,
                firstName,
                lastName,
                role: 'User'
            });
        }

        // Add membership to community
        user.memberships.push({
            community: community._id,
            role: communityRole || 'Member'
        });

        await user.save();

        await logOnly(req, 'member.add', `Added ${user.firstName} ${user.lastName} to the team`);
        res.redirect(`/community/members?success=Member added successfully`);

    } catch (error) {
        console.error('Create member error:', error);
        const community = await Community.findById(req.communityId).lean();
        res.render('community/member-form', {
            title: `Add Member - ${community.name}`,
            community,
            member: req.body,
            isNewUser: true,
            error: 'Failed to create member. Please try again.'
        });
    }
});

/**
 * POST /community/members/:userId/update-role - Update member's role
 */
router.post('/members/:userId/update-role', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const { communityRole } = req.body;
        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.redirect('/community/members?error=User not found');
        }

        const membership = user.memberships.find(
            m => m.community.toString() === req.communityId.toString()
        );

        if (!membership) {
            return res.redirect('/community/members?error=User is not a member of this community');
        }

        // Check if this is the owner (can't demote owner)
        const community = await Community.findById(req.communityId);
        if (community.owner.toString() === user._id.toString() && communityRole !== 'Admin') {
            return res.redirect('/community/members?error=Cannot change the owner\'s role');
        }

        membership.role = communityRole;
        await user.save();

        await logOnly(req, 'member.role', `Changed the role of ${user.firstName} ${user.lastName} to ${communityRole}`);
        res.redirect('/community/members?success=Role updated successfully');

    } catch (error) {
        console.error('Update role error:', error);
        res.redirect('/community/members?error=Failed to update role');
    }
});

/**
 * POST /community/members/:userId/remove - Remove member from community
 */
router.post('/members/:userId/remove', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const user = await User.findById(req.params.userId);

        if (!user) {
            return res.redirect('/community/members?error=User not found');
        }

        // Check if this is the owner (can't remove owner)
        const community = await Community.findById(req.communityId);
        if (community.owner.toString() === user._id.toString()) {
            return res.redirect('/community/members?error=Cannot remove the owner from the community');
        }

        // Remove membership
        user.memberships = user.memberships.filter(
            m => m.community.toString() !== req.communityId.toString()
        );
        await user.save();

        await logOnly(req, 'member.remove', `Removed ${user.firstName} ${user.lastName} from the team`);
        res.redirect('/community/members?success=Member removed successfully');

    } catch (error) {
        console.error('Remove member error:', error);
        res.redirect('/community/members?error=Failed to remove member');
    }
});

/**
 * GET /community/settings - Community settings page
 */
router.get('/settings', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId).lean();

        if (!community) {
            return res.status(404).render('error', {
                title: 'Not Found',
                message: 'Community not found.',
                error: { status: 404 }
            });
        }

        const farmDoc = await mongoose.model('Settings').findOne({ community: community._id }).lean();
        const farmValues = cattleSettings.farmValues(farmDoc);
        // This page used to save its cattle numbers where nothing read them. Point out any that differ from what is really used.
        const inUse = cattleSettings.resolve(farmDoc);
        const old = community.cattleSettings || {};
        const oldDefaults = k => { const p = Community.schema.path(`cattleSettings.${k}`); return p ? p.defaultValue : undefined; };
        const neverApplied = cattleSettings.FIELDS.filter(x => old[x.key] != null && old[x.key] !== oldDefaults(x.key) && old[x.key] !== inUse[x.key])
            .map(x => ({ label: x.label, saved: old[x.key], used: inUse[x.key] }));

        res.render('community/settings', {
            title: `${community.name} - Settings`,
            community,
            fields: cattleSettings.FIELDS,
            farmValues,
            neverApplied,
            success: req.query.success || null,
            error: req.query.error || null
        });

    } catch (error) {
        console.error('Settings page error:', error);
        res.status(500).render('error', {
            title: 'Error',
            message: 'Failed to load settings.',
            error: { status: 500 }
        });
    }
});

/**
 * POST /community/settings - Update community settings
 */
router.post('/settings', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId);

        if (!community) {
            return res.status(404).render('error', {
                title: 'Not Found',
                message: 'Community not found.',
                error: { status: 404 }
            });
        }
        const t = await track(req, [[Community, { _id: community._id }]]);

        const {
            name, description, contactPhone, contactEmail,
            street, city, state, country, postalCode,
            primaryColor, secondaryColor, accentColor,
            allowMemberInvites, requireApproval, maxMembers
        } = req.body;

        // Update basic info
        if (name) community.name = name;
        community.description = description || '';
        community.contactPhone = contactPhone || '';
        community.contactEmail = contactEmail || '';
        community.address = {
            street: street || '',
            city: city || '',
            state: state || '',
            country: country || '',
            postalCode: postalCode || ''
        };

        // Update theme
        if (primaryColor) community.theme.primaryColor = primaryColor;
        if (secondaryColor) community.theme.secondaryColor = secondaryColor;
        if (accentColor) community.theme.accentColor = accentColor;

        // Update settings
        community.settings.allowMemberInvites = allowMemberInvites === 'on';
        community.settings.requireApproval = requireApproval !== 'off';
        if (maxMembers) community.settings.maxMembers = parseInt(maxMembers) || 50;

        await community.save();

        await t.save('settings.farm', 'Changed the farm information', { link: '/community/settings', community: community._id });
        res.redirect('/community/settings?success=Settings updated successfully');

    } catch (error) {
        console.error('Update settings error:', error);
        res.redirect('/community/settings?error=Failed to update settings');
    }
});

/**
 * POST /community/settings/cattle - Update cattle-specific settings
 */
router.post('/settings/cattle', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }
        const { set, unset, errors } = cattleSettings.parse(req.body);
        if (errors.length) return res.redirect('/community/settings?error=' + encodeURIComponent(errors.join(' ')) + '#cattle');

        // Saved where the alerts and dates read them. A blank box goes back to the default.
        const Settings = mongoose.model('Settings');
        const farm = { community: req.communityId };
        const t = await track(req, [[Settings, farm]]);
        const doc = await Settings.findOne(farm) || new Settings(farm);
        for (const [k, v] of Object.entries(set)) doc[k] = v;
        for (const k of unset) doc[k] = undefined;
        if (unset.includes('femaleWeaningDays') || unset.includes('maleWeaningDays')) doc.weaningDays = undefined; // old shared value
        await doc.save();
        await t.save('settings.cattle', 'Changed the farm cattle settings', { link: '/community/settings#cattle' });

        res.redirect('/community/settings?success=Cattle settings updated successfully');

    } catch (error) {
        console.error('Update cattle settings error:', error);
        res.redirect('/community/settings?error=Failed to update cattle settings');
    }
});

// ============== IMPORT / EXPORT ROUTES ==============

/**
 * GET /community/data - Data management page (import/export)
 */
router.get('/data', isAdmin, async (req, res) => {
    try {
        if (!req.communityId) {
            return res.redirect('/select-community');
        }

        const community = await Community.findById(req.communityId).lean();
        if (!community) {
            return res.status(404).render('error', {
                title: 'Not Found',
                message: 'Community not found.',
                error: { status: 404 }
            });
        }

        // Get counts for display
        const Cow = mongoose.model('Cow');
        const Bull = mongoose.model('Bull');
        const Calf = mongoose.model('Calf');
        const Insemination = mongoose.model('Insemination');
        const Audit = mongoose.model('Audit');
        const Settings = mongoose.model('Settings');

        const [cowCount, bullCount, calfCount, insemCount, auditCount] = await Promise.all([
            Cow.countDocuments({ community: community._id }),
            Bull.countDocuments({ community: community._id }),
            Calf.countDocuments({ community: community._id }),
            Insemination.countDocuments({ community: community._id }),
            Audit.countDocuments({ community: community._id })
        ]);

        res.render('community/data', {
            title: 'Data Management',
            community,
            counts: { cows: cowCount, bulls: bullCount, calves: calfCount, inseminations: insemCount, audits: auditCount }
        });

    } catch (error) {
        console.error('Data management page error:', error);
        res.status(500).render('error', {
            title: 'Error',
            message: 'Failed to load data management page.',
            error: { status: 500 }
        });
    }
});

/**
 * GET /community/export/:type - Download a backup (all, settings, cows, bulls, calves)
 */
router.get('/export/:type', isAdmin, backup.download);

/**
 * POST /community/import/preview - Read a backup file and say what it would do. Changes nothing.
 * POST /community/import/execute - Import it. Can be undone from History.
 */
const importing = work => async (req, res) => {
    try {
        if (!req.communityId) return res.status(400).json({ error: 'Choose a farm first.' });
        res.json(await work(req));
    } catch (error) {
        if (error instanceof backup.BadFile) return res.status(400).json({ error: error.message });
        console.error('Import error:', error);
        res.status(500).json({ error: 'The import could not be finished. If anything was changed, you can undo it in History.' });
    }
};
router.post('/import/preview', isAdmin, importing(req => backup.preview(req.body, req.communityId)));
router.post('/import/execute', isAdmin, importing(async req => {
    const { importData, decisions } = req.body || {};
    return { success: true, results: await backup.run(req, importData, decisions || {}, req.communityId) };
}));

module.exports = router;

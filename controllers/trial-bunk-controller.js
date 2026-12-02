// Trial Bunks (tkt #517) — give a prospect a made-up bunk for 2-3 days, and the
// report of every trial given and how much it was used.
const moment = require('moment');
const TrialBunkService = require('../services/trial-bunk-service');

const fmtDate = (d) => (d ? moment(d).format('DD-MMM-YYYY') : '');
const canDelete = (user) => ['SuperUser', 'PowerUser'].includes(user.Role);

// What the trial row shows as its status
function statusOf(t) {
    if (t.status === 'CONVERTED') return { code: 'CONVERTED', label: 'Converted', badge: 'success' };
    if (t.status === 'ACTIVE' && t.end_date >= TrialBunkService.today()) return { code: 'RUNNING', label: 'Running', badge: 'primary' };
    return { code: 'ENDED', label: 'Ended', badge: 'secondary' };
}

function whatsAppText(req, trial, password) {
    const url = `https://${req.get('host')}/login`;
    return [
        'Your PetroMath trial bunk is ready.',
        '',
        `Open: ${url}`,
        `User name: ${trial.login_name}`,
        `Password: ${password}`,
        '',
        `You can use it till ${fmtDate(trial.end_date)}.`,
        'It has sample pumps, staff, customers and past shifts. Open a shift, close it and look at the reports.',
    ].join('\n');
}

module.exports = {
    // GET /trial-bunks — create form + report
    async getList(req, res, next) {
        try {
            const filters = {
                status: req.query.status || '',
                createdBy: req.query.created_by || '',
                from: req.query.from || '',
                to: req.query.to || '',
            };
            const [trials, settings, activeCount] = await Promise.all([
                TrialBunkService.listTrials(filters), TrialBunkService.getSettings(), TrialBunkService.countActive()]);
            const usage = await TrialBunkService.getUsage(trials);
            const allForGivers = filters.createdBy ? await TrialBunkService.listTrials({}) : trials;
            const givers = [...new Map(allForGivers.map((t) => [t.created_by, t.given_by_name || t.created_by])).entries()];

            const created = req.session.trialCreated || null;
            delete req.session.trialCreated;
            res.render('trial-bunks', {
                title: 'Trial Bunks',
                user: req.user,
                mobileReady: true,
                trials: trials.map((t) => ({ ...t, st: statusOf(t), usage: usage[t.trial_id],
                    purgeOn: t.data_deleted_at ? null : TrialBunkService.addDays(t.end_date, TrialBunkService.PURGE_AFTER_DAYS + 1) })),
                filters, givers, settings, activeCount, created,
                canDelete: canDelete(req.user),
                messages: req.flash(),
                moment,
            });
        } catch (err) {
            next(err);
        }
    },

    // POST /trial-bunks — create a trial
    async create(req, res) {
        try {
            const { trial, password } = await TrialBunkService.createTrial(req.body, req.user);
            req.session.trialCreated = {
                code: trial.location_code, login: trial.login_name, password, end: fmtDate(trial.end_date),
                phone: trial.phone, leadId: trial.lead_id, text: whatsAppText(req, trial, password),
            };
        } catch (err) {
            console.error('Trial create:', err);
            req.flash('error', err.message);
        }
        res.redirect('/trial-bunks');
    },

    // GET /trial-bunks/:id — one trial: details and the pages opened, day by day
    async getDetail(req, res, next) {
        try {
            const trial = await TrialBunkService.getTrial(req.params.id);
            if (!trial) return res.status(404).send('Trial not found.');
            const usage = (await TrialBunkService.getUsage([trial]))[trial.trial_id];
            const rows = await TrialBunkService.getActivity(trial);
            const days = [];
            for (const r of rows) {
                const day = moment(r.day).format('YYYY-MM-DD');
                let d = days[days.length - 1];
                if (!d || d.day !== day) { d = { day, pages: [], hits: 0 }; days.push(d); }
                d.pages.push(r);
                d.hits += Number(r.hits);
            }
            res.render('trial-bunk-detail', {
                title: 'Trial Bunks',
                user: req.user,
                mobileReady: true,
                trial, st: statusOf(trial), usage, days,
                canDelete: canDelete(req.user),
                messages: req.flash(),
                moment,
            });
        } catch (err) {
            next(err);
        }
    },

    // POST /trial-bunks/:id/:action — extend, end, password, converted, delete
    async action(req, res) {
        const id = req.params.id;
        const by = req.user.User_Name;
        const back = req.body.back === 'detail' ? `/trial-bunks/${id}` : '/trial-bunks';
        try {
            switch (req.params.action) {
            case 'extend':
                await TrialBunkService.extendTrial(id, by);
                req.flash('success', 'Trial extended by 1 day.');
                break;
            case 'end':
                await TrialBunkService.endTrial(id, by);
                req.flash('success', `Trial ended. The login stops now; the data is deleted ${TrialBunkService.PURGE_AFTER_DAYS} days later.`);
                break;
            case 'password': {
                const password = await TrialBunkService.resetPassword(id, by);
                const trial = await TrialBunkService.getTrial(id);
                req.session.trialCreated = {
                    code: trial.location_code, login: trial.login_name, password, end: fmtDate(trial.end_date),
                    phone: trial.phone, reset: true, text: whatsAppText(req, trial, password),
                };
                return res.redirect('/trial-bunks');
            }
            case 'converted':
                if (!canDelete(req.user)) throw new Error('Only SuperUser or PowerUser can mark a trial Converted.');
                await TrialBunkService.markConverted(id, req.body.converted_location_code, by);
                req.flash('success', 'Marked Converted.');
                break;
            case 'delete': {
                if (!canDelete(req.user)) throw new Error('Only SuperUser or PowerUser can delete a trial\'s data.');
                const trial = await TrialBunkService.getTrial(id);
                if (trial && trial.status === 'ACTIVE' && trial.end_date >= TrialBunkService.today()) await TrialBunkService.endTrial(id, by);
                const r = await TrialBunkService.purgeTrialData(id, by);
                req.flash('success', r.already ? 'The data was already deleted.' : 'Trial data deleted. Its history stays in this report.');
                break;
            }
            default:
                return res.status(404).send('Unknown action.');
            }
        } catch (err) {
            console.error(`Trial ${req.params.action}:`, err);
            req.flash('error', err.message);
        }
        res.redirect(back);
    },

    // GET /trial-welcome — the prospect's first page: name and bunk name
    async getWelcome(req, res, next) {
        try {
            const trial = await TrialBunkService.getTrialByCode(req.user.location_code);
            if (!trial || trial.person_id !== req.user.Person_id) return res.redirect('/');
            if (trial.details_entered_at) return res.redirect('/');
            res.render('trial-welcome', {
                title: 'Welcome',
                user: req.user,
                mobileReady: true,
                trial,
                endText: fmtDate(trial.end_date),
                values: {},
                messages: req.flash(),
            });
        } catch (err) {
            next(err);
        }
    },

    // POST /trial-welcome
    async saveWelcome(req, res, next) {
        try {
            const trial = await TrialBunkService.getTrialByCode(req.user.location_code);
            if (!trial || trial.person_id !== req.user.Person_id) return res.redirect('/');
            try {
                const { name } = await TrialBunkService.saveProspectDetails(trial, req.body);
                // The session keeps the login's details; show the new name straight away
                req.user.Person_Name = name;
                if (req.session.passport && req.session.passport.user) req.session.passport.user.Person_Name = name;
            } catch (err) {
                return res.render('trial-welcome', {
                    title: 'Welcome', user: req.user, mobileReady: true, trial, endText: fmtDate(trial.end_date),
                    values: req.body, messages: { error: [err.message] },
                });
            }
            req.session.save(() => res.redirect('/'));
        } catch (err) {
            next(err);
        }
    },
};

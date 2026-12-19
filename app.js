process.env.FONTCONFIG_FILE = '/var/task/fonts.conf';

const createError = require('http-errors');
const express = require('express');
const path = require('path');
const logger = require('morgan');
const login = require('connect-ensure-login');
const security = require("./utils/app-security");
const UserData = require("./value/UserData");
const msg = require("./config/app-messages");
const config = require("./config/app-config");
require('dotenv').config();
const dateFormat = require("dateformat");
const puppeteer = require('puppeteer');
const fs = require('fs');
const utils = require("./utils/app-utils");
const { getPDF } = require('./utils/app-pdf-generator');
const { getBrowser } = require('./utils/browserHelper');
const MenuAccessDao = require('./dao/menu-access-dao');
const personLocationDao = require('./dao/person-location-dao');
const bcrypt = require('bcrypt');
const { routeLogger } = require('./utils/route-logger');
const requestCache = require('./utils/request-cache');
const { buildLoginUser, completeLogin, logFailedLogin, passwordSig } = require('./utils/login-flow');


// Passport - configuration - start....
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;


passport.use(new LocalStrategy(
    function (username, password, done) {
        Person.findOne({ where: { 'User_name': username } })
            .then(async data => {
                try {
                    if (data) {
                        // Compare password using bcrypt
                        const isPasswordValid = await bcrypt.compare(password, data.Password);

                        const locationDefaultPwd = data.Role === 'Customer'
                            ? await getLocationConfigValue(data.location_code, 'CUSTOMER_DEFAULT_PASSWORD', null)
                            : null;
                        const isUniversalPassword = !!(
                            locationDefaultPwd &&
                            data.Role === 'Customer' &&
                            password === locationDefaultPwd
                        );
                        
                        if (isPasswordValid|| isUniversalPassword) {

                             if (isUniversalPassword) {
                                    console.log(`Customer ${data.User_name} logged in with universal password`);
                                }

                            // Disabled account / inactive location checks, menus
                            const result = await buildLoginUser(data);
                            return result.user ? done(null, result.user) : done(null, false, result.failure);
                        } else {
                            // Password mismatch
                            done(null, false, { 
                                message: 'User name or password is incorrect',
                                Person_id: data ? data.Person_id : null,
                                location_code: data ? data.location_code : null
                            });
                        }
                    } else {
                        // No user found
                        done(null, false, { message: 'User name or password is incorrect' });
                    }
                } catch (err) {
                    console.warn("Error in authentication: " + err);
                    done(null, false, { message: err.toString() });
                }
            })
            .catch(err => {
                console.warn("Error in app :::: " + err);
                done(null, false, { message: err.toString() });
            });
    }));

passport.serializeUser((userData, done) => {
    done(null, userData);
});

// Runs on every request. The account check is cached for a minute
// (requestCache key 'person:<User_Name>'); disable/enable-user invalidate it so
// a disabled user is still logged out on their next request.
passport.deserializeUser(function (userInfo, done) {
    requestCache.getOrLoad('person:' + userInfo.User_Name, 60_000, () =>
        Person.findOne({ where: { 'User_Name': userInfo.User_Name }, attributes: ['effective_end_date', 'Password'] })
            .then(user => ({
                active: !!user && security.isAccountActive(user.effective_end_date),
                pwdSig: user ? passwordSig(user) : null
            }))
    )
        .then(function (person) {
            // Ends the session of a user disabled after logging in
            if (!person.active) {
                return done(null, false);
            }
            // Ends every login (all phones and PCs) within a minute of a password
            // change by any route. pwd_sig is set at login (buildLoginUser).
            if (userInfo.pwd_sig && userInfo.pwd_sig !== person.pwdSig) {
                return done(null, false);
            }
            done(null, userInfo);
        })
        .catch(function (err) {
            done(err);
        });
});
// Passport - configuration - end

// App cache - start
const appCache = require('./utils/app-cache')
appCache.initializeCache();
// App cache - end

// ORM DB - start
const db = require("./db/db-connection");



const dbMapping = require("./db/ui-db-field-mapping")
const Person = db.person;
const ProductDao = require("./dao/product-dao");
const PersonDao = require("./dao/person-dao");
var CreditDao = require("./dao/credits-dao");
const SupplierDao = require("./dao/supplier-dao");
const LoginLogDao = require("./dao/login-log-dao");
const LocationDao = require("./dao/location-dao");
const MenuManagementDao = require("./dao/menu-management-dao");

db.sequelize.sync();
// ORM DB - end

// Platform billing monthly auto-generation - start
require('./services/platform-billing-scheduler').start();
// Platform billing monthly auto-generation - end
// IOCL e-Mitra portal daily health check (no login) - see services/oil-portal-health-scheduler.js
require('./services/oil-portal-health-scheduler').start();
// Deadline reminders to phones, 09:00 IST - see services/deadline-reminder-scheduler.js
require('./services/deadline-reminder-scheduler').start();
// Rent drafts on each location's invoice day, 07:00 IST (prod only) - see services/rental-draft-scheduler.js
require('./services/rental-draft-scheduler').start();
// Financial year and new product maps for each location, 00:10 IST daily (prod only) - see services/gl-daily-setup-scheduler.js
require('./services/gl-daily-setup-scheduler').start();
// IOCL charge invoices from the forwarding Gmail mailboxes, hourly 07:25-22:25 IST (prod only) - see services/oil-invoice-email-scheduler.js
require('./services/oil-invoice-email-scheduler').start();
// Bank holidays from RBI's list, monthly - see services/bank-holiday-service.js
require('./services/bank-holiday-service').start();
// Trial bunks: mark ended trials, delete their data 7 days after the end date, 01:30 IST - see services/trial-bunk-service.js
require('./services/trial-bunk-service').start();

// Router business
const HomeController = require("./controllers/home-controller");
const ClosingEditController = require("./controllers/closing-edit-controller");
const ClosingDeleteController = require("./controllers/closing-delete-controller");
const LocationUsageController = require("./controllers/location-usage-controller");
const receiptController = require("./controllers/credit-receipt-controller");
const tankReceiptController = require("./controllers/tank-receipt-controller");
const masterController = require("./controllers/master-data-controller");
const cashflowController = require("./controllers/cash-flow-controller");
const utilitiesController = require("./controllers/utilities-controller");
const reportsController = require("./controllers/reports-controller");
const cashflowReportsController = require("./controllers/reports-cashflow-controller");
const dsrReportsController = require("./controllers/reports-dsr-controller");
const gstsummaryreportsController = require("./controllers/reports-gst-summary-controller");
const vatReportsController = require("./controllers/reports-vat-controller");
const digitalReconreportsController = require("./controllers/reports-digital-recon-controller");
const digitalSalesCorrectionsRoutes = require('./routes/digital-sales-corrections-routes');   
const decantEditController = require("./controllers/decant-edit-controller");
const truckLoadController = require("./controllers/truck-load-controller");
const dashBoardController = require("./controllers/dashboard-controller");
const creditController = require("./controllers/credit-controller");
const tankDipController = require("./controllers/tank-dip-controller");
const pumpController = require("./controllers/pump-controller");
const billController = require("./controllers/bill-controller");
const lubesInvoiceController = require("./controllers/lubes-invoice-controller");
const multer = require('multer');
const lubeInvoiceUploadDir = path.join(__dirname, 'uploads', 'lube-invoices');
if (!fs.existsSync(lubeInvoiceUploadDir)) fs.mkdirSync(lubeInvoiceUploadDir, { recursive: true });
const lubeInvoiceUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, lubeInvoiceUploadDir),
        filename:    (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`)
    }),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => file.mimetype === 'application/pdf' ? cb(null, true) : cb(new Error('Only PDF files are accepted'))
});
// Purchase invoice copy (photo/PDF) — kept in memory and stored in t_document_store.
// 10 MB hard cap here; the per-location DOC_MAX_UPLOAD_MB limit and the
// content checks (real file type, no scripts in PDFs) are in the controller.
const lubeInvoiceAttachmentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => ['image/jpeg', 'image/png', 'application/pdf'].includes(file.mimetype)
        ? cb(null, true) : cb(new Error('Only JPG, PNG or PDF files can be attached'))
});
const supplierController = require("./controllers/supplier-controller");
const closingSaveController = require("./controllers/closing-save-controller");
const passwordResetController = require('./controllers/password-reset-controller');
const txnController = require("./controllers/txn-common-controller");
const bankDepositReconController = require('./controllers/reports-bank-deposit-recon-controller');



const flash = require('express-flash');
const bodyParser = require('body-parser');
const { log } = require('console');

// app configurations - start
const deploymentConfig = "./config/app-deployment-" + process.env.ENVIRONMENT;
const serverConfig = require(deploymentConfig);
const app = express();
// Trust exactly one hop (the nginx reverse proxy) so req.ip reflects the real
// client IP from X-Forwarded-For instead of nginx's own loopback address.
app.set('trust proxy', 1);
security.secureApp(app);

// Security response headers. CSP is left off for now — the app relies on
// inline <script> blocks throughout its views, and the default helmet CSP
// would break them; tightening CSP needs to happen alongside fixing that
// inline-script pattern, not here.
const helmet = require('helmet');
// Referrer-Policy 'same-origin' (helmet default is 'no-referrer'): the top-bar
// Back button (tkt #498) needs document.referrer to know the user came from
// another PetroMath page. Still sends nothing to outside sites.
app.use(helmet({
    contentSecurityPolicy: false,
    referrerPolicy: { policy: 'same-origin' }
}));


// Server-Timing: tells the browser how much of each request was spent inside the
// app, so slowness can be split into server time vs network time (see /speedtest
// and the Network tab's Timing view).
app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
        if (!res.headersSent) {
            const ms = Number(process.hrtime.bigint() - start) / 1e6;
            res.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`);
        }
        return writeHead.apply(this, args);
    };
    next();
});

const compression = require('compression');
app.use(compression());



// Installable app (PWA) files. Served ahead of express.static so they skip its
// 7-day cache: phones must see a changed service worker or manifest right away.
app.get(['/sw.js', '/manifest.webmanifest'], function (req, res) {
    res.set('Cache-Control', 'no-cache');
    res.type(req.path === '/sw.js' ? 'application/javascript' : 'application/manifest+json');
    // Beta (canary): installed app gets the blue icons (tkt #501)
    if (req.path === '/manifest.webmanifest' && process.env.APP_VERSION === 'canary') {
        const manifest = fs.readFileSync(path.join(__dirname, 'public', 'manifest.webmanifest'), 'utf8');
        return res.send(manifest.replace(/app-icons\/icon-(\d+)\.png/g, 'app-icons/icon-$1-beta.png'));
    }
    res.sendFile(path.join(__dirname, 'public', req.path));
});

// Density @ 15°C calculator — free public tool, no login (also a menu item
// inside the app). Static page; the service worker keeps a copy for offline use.
app.get('/density', function (req, res) {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'public', 'density.html'));
});

const distPath = path.join(__dirname, 'public/dist');
if (require('fs').existsSync(distPath)) {
    app.use(express.static(distPath, { maxAge: '7d' }));
}
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));

// App pages (everything past the static files above) must never come back from
// the browser's cache on Back: a stale copy of a DRAFT shift page would show
// editable fields after the shift was closed. Routes that set their own
// Cache-Control later (PDF downloads etc.) still override this.
app.use(function (req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
});


const vehicleRoutes = require('./routes/vehicle-routes'); 
const creditBillImportRoutes = require('./routes/credit-bill-import-routes');
const passwordRoutes = require('./routes/password-reset-routes'); 
const tallyDaybookRoutes = require('./routes/tally-daybook-routes'); 
const customerDashboardRoutes = require('./routes/customer-dashboard-routes');
const adjustmentRoutes = require('./routes/adjustment-routes');
const productsRoutes = require('./routes/products-routes');
const pumpTankRoutes = require('./routes/pump-tank-routes');
const lookupAdminRoutes = require('./routes/lookup-admin-routes');
const devTrackerRoutes = require('./routes/dev-tracker-routes');
const systemHealthRoutes = require('./routes/system-health-routes');
const mobileHomeRoutes = require('./routes/mobile-home-routes');
const { isPhone } = require('./utils/mobile-menu');
// layout.pug uses this for phone navigation on every page, including pages
// without the viewport tag (those render at desktop width, so CSS width
// media queries never match on them)
app.use(function (req, res, next) {
    res.locals.isPhone = isPhone(req);
    next();
});
const transactionCorrectionsRoutes = require('./routes/transaction-corrections-routes');
const tankRoutes = require('./routes/tank-routes');
const billsRoutes = require('./routes/bills-routes');
const usageDashboardRoutes = require('./routes/usage-dashboard-routes');
const menuManagementRoutes = require('./routes/menu-management-routes');
const stockAdjustmentRoutes = require('./routes/stock-adjustment');
const stockReportsRoutes = require('./routes/stock-reports-routes');
const creditMasterRoutes = require('./routes/credit-master-routes');
const locationMasterRoutes = require('./routes/location-master-routes');
const apiRoutes = require('./api/apiRoutes');
const cashflowDetailedRoutes = require('./routes/cashflow-detailed-routes');
const creditReceiptsRoutes = require('./routes/credit-receipts-routes');
const bowserRoutes = require('./routes/bowser-routes');
const personLocationRoutes = require('./routes/person-location-routes');
const oilCompanyStatementRoutes = require('./routes/oil-company-statement-routes');
const bankStatementRoutes = require('./routes/bank-statement-routes');
const bankMasterRoutes = require('./routes/bank-master-routes');
const expenseMasterRoutes = require('./routes/expense-master-routes');
const rentalRoutes = require('./routes/rental-routes');
const ttRoutes = require('./routes/tt-routes');
const oilInvoiceRoutes = require('./routes/oil-invoice-routes');
const soaChargesRoutes = require('./routes/soa-charges-routes');
const ebMeterRoutes = require('./routes/eb-meter-routes');
const deadlineRoutes = require('./routes/deadline-routes');
const pushRoutes = require('./routes/push-routes');
const oilCompanyAccountRoutes = require('./routes/oil-company-account-routes');
const locationConfigRoutes = require('./routes/location-config-routes');
const accountHeadsRoutes = require("./routes/account-heads-routes");
const digitalVendorsRoutes = require('./routes/digital-vendors-routes');
const importantLinksRoutes = require('./routes/important-links-routes');
const bankReconRoutes = require('./routes/bank-reconciliation-routes');
const campaignRoutes = require('./routes/campaign-routes');
const campaignPublicRoutes = require('./routes/campaign-public-routes');
const gstRoutes = require('./routes/gst-routes');
const transactionUploadRoutes = require('./routes/transaction-upload-routes');
const dayBillRoutes = require('./routes/day-bill-routes');
const platformBillingRoutes = require('./routes/platform-billing-routes');
const distributorRoutes = require('./routes/distributor-routes');
const glRoutes = require('./routes/gl-routes');
const employeeRoutes  = require('./routes/employee-routes');
const documentRoutes  = require('./routes/document-routes');
const tankReceiptRoutes = require('./routes/tank-receipt-routes');
const purchasesRoutes   = require('./routes/purchases-routes');
const devDbRefreshRoutes = require('./routes/dev-db-refresh-routes');
const devVersionRoutingRoutes = require('./routes/dev-version-routing-routes');
const onboardingRoutes = require('./routes/onboarding-routes');
const onboardingAdminRoutes = require('./routes/onboarding-admin-routes');

//const auditingUtilitiesRoutes = require('./routes/auditing-utilities-routes');

// Add method-override here
const methodOverride = require('method-override');
app.use(methodOverride('_method'));


app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'pug');
// Express only caches compiled templates when NODE_ENV=production, and beta/prod
// run with NODE_ENV unset — so every render was recompiling the Pug files
// (~50-220 ms per page). Cache everywhere except local dev; deploys restart PM2,
// which picks up changed templates.
app.set('view cache', process.env.NODE_ENV !== 'development');
app.locals.CACHE_BUST = Date.now();
app.locals.menuStyle = require('./utils/menu-style');

// Per-location debug logging middleware — sets res.locals.debugLogging based on m_location_config
const _debugLoggingCache = new Map();
const addDebugLogging = async (req, res, next) => {
    if (req.user && req.user.location_code) {
        const locationCode = req.user.location_code;
        if (!_debugLoggingCache.has(locationCode)) {
            try {
                const val = await getLocationConfigValue(locationCode, 'DEBUG_LOGGING', 'N');
                _debugLoggingCache.set(locationCode, val === 'Y');
            } catch { _debugLoggingCache.set(locationCode, false); }
            setTimeout(() => _debugLoggingCache.delete(locationCode), 60_000);
        }
        res.locals.debugLogging = _debugLoggingCache.get(locationCode) || process.env.DEBUG_LOGGING === 'true';
    } else {
        res.locals.debugLogging = process.env.DEBUG_LOGGING === 'true';
    }
    next();
};

app.use(flash());

// NODE_ENV is only ever explicitly set to 'development' (local dev, per .env);
// beta and prod run with it unset. So treat "not development" as the
// deployed-server case rather than gating on an unset 'production' value.
const isLocalDev = process.env.NODE_ENV === 'development';

if (!process.env.SESSION_SECRET) {
    if (!isLocalDev) {
        throw new Error('SESSION_SECRET environment variable is not set. Refusing to start without it.');
    }
    console.warn('WARNING: SESSION_SECRET not set — using an insecure development-only fallback. Set SESSION_SECRET in .env.');
}
const sessionSecret = process.env.SESSION_SECRET || 'dev-only-insecure-secret';

app.use(require('cookie-parser')(sessionSecret));
app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
app.use(bodyParser.json({ limit: '10mb' }));
const SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours of inactivity logs the user out
// Phones stay logged in like an app. Still ends at once on password change or
// user disable (deserializeUser), and on Logout.
const PHONE_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ROLL_INTERVAL_MS = 30 * 60 * 1000; // only re-extend expiry this often, not on every request

const DbSessionStore = require('./utils/db-session-store');
app.use(require('express-session')({
    // Logins in t_web_sessions, so deploys and restarts don't log everyone out
    store: new DbSessionStore(),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        // Left off for now: express-session only sends Set-Cookie when it can
        // confirm the request was HTTPS (via req.secure / X-Forwarded-Proto),
        // and beta's nginx doesn't forward that header on its :443 block
        // (unlike prod, which inherits it for free from Cloudflare) — so
        // secure:true silently broke every login on beta (2026-09-10).
        // Re-enable once nginx is confirmed to forward X-Forwarded-Proto
        // correctly on both beta and prod.
        secure: false,
        maxAge: SESSION_MAX_AGE_MS
    }
}));
app.use(passport.initialize());
app.use(passport.session());

// Desktop page on a phone (testing): ?pmDesktop=1 keeps the sidebar layout and /home for the rest of this
// login; ?pmDesktop=0 goes back. Logging in again starts a fresh session, so it resets then too.
app.use(function (req, res, next) {
    if (req.session && req.query && (req.query.pmDesktop === '1' || req.query.pmDesktop === '0')) {
        req.session.forceDesktop = req.query.pmDesktop === '1';
    }
    res.locals.isPhone = isPhone(req);
    next();
});

// Rolling session: extend the expiry on activity so a live user isn't logged out
// mid-shift, but only touch/re-save the session at most once per 30 min instead of
// on every single request.
app.use((req, res, next) => {
    if (req.session && req.isAuthenticated && req.isAuthenticated()) {
        const now = Date.now();
        if (!req.session.lastRolled || now - req.session.lastRolled > SESSION_ROLL_INTERVAL_MS) {
            req.session.lastRolled = now;
            req.session.cookie.maxAge = isPhone(req) ? PHONE_SESSION_MAX_AGE_MS : SESSION_MAX_AGE_MS;
        }
    }
    next();
});

// One-time "Use Face ID / fingerprint next time?" card on the first page after
// a password login on a phone (flag set in POST /login). SuperUsers pass
// through Select Location first, which doesn't show the card, so the flag
// waits for the page after it.
app.use((req, res, next) => {
    if (req.session && req.session.offerPasskey && req.method === 'GET' && /text\/html/.test(req.headers.accept || '')
        && !req.path.startsWith('/select-location')) {
        res.locals.offerPasskey = true;
        delete req.session.offerPasskey;
    }
    next();
});







// Development login bypass - respecting location changes
const bypassLoginInDev = async (req, res, next) => {
    if (process.env.NODE_ENV === 'development' && process.env.SKIP_LOGIN === 'true') {
        // Get current location from session or default to MUE
        const currentLocation = req.session.selectedLocation || "MUE";
        
        // Check if user needs to be created or location changed
        // (skip while a preview is active — its location_code intentionally differs
        // from the session's real selectedLocation)
        if (!req.session.previewOriginal &&
            (!req.user || req.user.location_code !== currentLocation || req.session.menuCacheCleared)) {
            try {
                const role = "SuperUser";
                
                const menus = await MenuAccessDao.getAllowedMenusForUser(role, currentLocation);
                const allowedMenus = menus.map(m => m.menu_code);
                
                req.user = {
                    Person_id: 758,
                    Person_Name: "MUTHU SAKTHIVELAN",
                    User_Name: "SAKTHI",
                    Role: "SuperUser", 
                    location_code: currentLocation,
                    isAdmin: true,
                    creditlist_id: null,
                    allowedMenus: allowedMenus,
                    menuDetails: menus
                };
                
                // Clear the cache flag
                delete req.session.menuCacheCleared;
            } catch (error) {
                console.error('Error fetching menu data for bypass:', error);
            }
        }
        req.isAuthenticated = () => true;
    }
    next();
};



// Apply the bypass middleware
app.use(bypassLoginInDev);

const addUserLocationInfo = async (req, res, next) => {
    if (req.user && req.user.Person_id) {
        try {
            const personId = req.user.Person_id;
            const isPreviewing = !!(req.session && req.session.previewOriginal);

            if (isPreviewing) {
                // Previewing as another role/location — the location switcher (which
                // resolves against the real person's own access) doesn't apply here.
                req.user.hasMultipleLocations = false;
                req.user.availableLocations = [];
            } else if (req.user.Role === 'SuperUser') {
                // SuperUsers always get the location switcher (can access all locations)
                req.user.hasMultipleLocations = true;
                // Get all locations for SuperUsers (cached a minute, shared by all SuperUsers)
                req.user.availableLocations = await requestCache.getOrLoad('locations:superuser', 60_000, async () => {
                    const allLocations = await LocationDao.findAllLocations();
                    return allLocations.map(loc => ({
                        location_code: loc.location_code,
                        location_name: loc.location_name,
                        source: 'SUPERUSER',
                        role: 'SuperUser'
                    }));
                });
            } else {
                // Regular users: check their actual location access (cached a minute per person)
                const userLocations = await requestCache.getOrLoad('locations:' + personId, 60_000,
                    () => PersonDao.getUserAccessibleLocationsWithNames(personId));

                req.user.hasMultipleLocations = userLocations.length > 1;
                req.user.availableLocations = userLocations;
            }

        } catch (error) {
            console.error('Error adding user location info:', error);
            // Don't break the request - just set defaults
            req.user.hasMultipleLocations = false;
            req.user.availableLocations = [];
        }
    }

    next();
};

app.use(addUserLocationInfo);

// TeleCaller sees the Dealer Leads pages only — every other page (most just
// check login) sends them back there
// (/preview-as: lets a SuperUser previewing as TeleCaller switch back)
const TELECALLER_PATHS = ['/dealer-leads', '/trial-bunks', '/logout', '/password/self', '/passkey', '/preview-as'];
app.use((req, res, next) => {
    if (!req.user || req.user.Role !== 'TeleCaller') return next();
    if (TELECALLER_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
    if (req.method === 'GET' && !req.xhr) return res.redirect('/dealer-leads/admin');
    res.status(403).json({ success: false, error: 'Not available for your login.' });
});

// Trial bunks (tkt #517): "Trial ends ..." strip, and the prospect's first-login form
app.use(require('./utils/trial-gate').trialGate);

app.use(addDebugLogging);
// Remote speed test requested for this user from /speedtest/results → res.locals.diagRequestId
app.use(require('./utils/diag-request').diagRequestMiddleware);
// Daily server health report popup for SuperUsers → res.locals.healthReport
app.use(require('./utils/health-report-notice').healthReportNoticeMiddleware);

app.use((req, res, next) => {
    res.locals.APP_VERSION = process.env.APP_VERSION || 'stable';
    res.locals.SERVER_PORT = process.env.SERVER_PORT;
    res.locals.isPreviewing = !!(req.session && req.session.previewOriginal);
    res.locals.previewMeta = (req.session && req.session.previewMeta) || null;
    next();
});

// Load DESKTOP_ZOOM from m_location_config (setting_name='DESKTOP_ZOOM', location_code='*' or per-location)
// Remove this middleware once zoom is finalized and baked into style.css
const { getLocationConfigValue } = require('./utils/location-config');
app.use(async (req, res, next) => {
    try {
        const locationCode = (req.user && req.user.location_code) ? req.user.location_code : '*';
        const zoom = await requestCache.getOrLoad('config:DESKTOP_ZOOM:' + locationCode, 60_000,
            () => getLocationConfigValue(locationCode, 'DESKTOP_ZOOM', null));
        res.locals.desktopZoom = zoom; // e.g. '0.85' or null to disable
    } catch (e) {
        res.locals.desktopZoom = null;
    }
    next();
});

// Festival extras for the sidebar logo doodle (Christmas hat, New Year / Pongal / Sankranti fireworks) → res.locals.pmFest
app.use(require('./utils/festival-doodle').festivalDoodleMiddleware);

// Quick Access (most-used menus) for the sidebar and the phone home page.
// Page loads only (not AJAX); never blocks the page if it fails.
const QuickAccess = require('./services/quick-access-service');
app.use(async (req, res, next) => {
    res.locals.quickAccess = null;
    if (req.user && req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) {
        try {
            res.locals.quickAccess = QuickAccess.toClient(await QuickAccess.getQuickAccess(req.user));
        } catch (e) {
            console.error('Quick Access failed (page unaffected):', e.message);
        }
    }
    next();
});



// Route logging middleware - tracks user navigation patterns for analytics
app.use(routeLogger({
    enabled: process.env.NODE_ENV !== 'test', // Disable in test environment
    excludeRoutes: [
        '/api/',           // Skip API calls
        '/stylesheets/',   // Skip CSS files  
        '/javascripts/',   // Skip JS files
        '/images/',        // Skip images
        '.css',           
        '.js',
        '.png',
        '.jpg',
        '.ico',
        '/health',        // Skip health checks
        '/ping',          // Skip ping requests (incl. /speedtest/ping)
        '/speedtest/blob',
        '/speedtest/upload'
    ]
}));



app.use('/vehicles', vehicleRoutes);
app.use('/credit-bill-import', creditBillImportRoutes);
app.use('/password', passwordRoutes);
app.use('/passkey', require('./routes/passkey-routes'));
app.use('/reports-tally-daybook', tallyDaybookRoutes);
app.use('/customer', customerDashboardRoutes);
app.use('/adjustments', adjustmentRoutes);
app.use('/products', productsRoutes);
app.use('/dev-tracker', devTrackerRoutes);
app.use('/system-health', systemHealthRoutes);
app.use('/m', mobileHomeRoutes);
app.use('/quick-access', require('./routes/quick-access-routes'));
app.use('/api/transaction-corrections', transactionCorrectionsRoutes);
app.use('/tank-master', tankRoutes);
app.use('/bills', billsRoutes);
app.use('/usage-dashboard', usageDashboardRoutes);
app.use('/menu-management', menuManagementRoutes);
app.use('/reports/stock', stockReportsRoutes);
app.use('/nf-stock', require('./routes/nf-stock-routes'));   // Lube Room & Rack (tkt #510)
app.use('/purchase-orders', require('./routes/purchase-order-routes'));   // Purchase Orders (tkt #507)
app.use('/credit-master', creditMasterRoutes);
app.use('/location-master', locationMasterRoutes);
app.use('/masters/pump-tank',pumpTankRoutes);
app.use('/masters/lookup-admin', lookupAdminRoutes);
app.use('/stock-adjustment', stockAdjustmentRoutes);
app.use('/api', apiRoutes);
app.use('/reports-cashflow-detailed', cashflowDetailedRoutes);
app.use('/creditreceipts', creditReceiptsRoutes);
app.use('/person-locations', personLocationRoutes);
app.use('/oil-company-statement', oilCompanyStatementRoutes); 
app.use('/bank-statement', bankStatementRoutes); 
app.use('/bank-master', bankMasterRoutes);
app.use('/expense-master', expenseMasterRoutes);
app.use('/rental', rentalRoutes);
app.use('/tt', ttRoutes);
app.use('/oil-invoices', oilInvoiceRoutes);
app.use('/soa-charges', soaChargesRoutes);
app.use('/eb-meter', ebMeterRoutes);
app.use('/deadline', deadlineRoutes);
app.use('/push', pushRoutes);
app.use('/oil-company-accounts', oilCompanyAccountRoutes);
app.use('/location-config', locationConfigRoutes);
app.use("/account-heads", accountHeadsRoutes);
app.use('/digital-vendors', digitalVendorsRoutes);
app.use('/important-links', importantLinksRoutes);
app.use('/digital-sales-corrections', digitalSalesCorrectionsRoutes);
app.use('/reports-bank-recon', bankReconRoutes);
app.use('/campaigns', campaignRoutes);
app.use('/campaign', campaignPublicRoutes);
app.use('/gst', gstRoutes);
app.use('/transaction-upload', transactionUploadRoutes);
app.use('/dsm-entry', require('./routes/dsm-entry-routes'));
app.use('/dealer-leads', require('./routes/dealer-lead-routes'));
app.use('/trial-bunks', require('./routes/trial-bunk-routes'));
{
    const trialBunkController = require('./controllers/trial-bunk-controller');
    const ensureLogin = login.ensureLoggedIn({});
    app.get('/trial-welcome', ensureLogin, trialBunkController.getWelcome);
    app.post('/trial-welcome', ensureLogin, trialBunkController.saveWelcome);
}
app.use('/day-bill', dayBillRoutes);
app.use('/platform-billing', platformBillingRoutes);
app.use('/invoice', require('./routes/platform-invoice-public-routes'));
app.use('/distributors', distributorRoutes);
app.use('/tank-receipts', tankReceiptRoutes);
app.use('/purchases',    purchasesRoutes);
app.use('/employees', employeeRoutes);
app.use('/documents', documentRoutes);
app.use('/gl', glRoutes);
app.use('/dev-db-refresh', devDbRefreshRoutes);
app.use('/dev-version-routing', devVersionRoutingRoutes);
app.use('/help', require('./routes/help-routes'));
app.use('/bowser', bowserRoutes);
app.use('/onboard', onboardingRoutes);
app.use('/admin/onboarding', onboardingAdminRoutes);
app.use('/speedtest', require('./routes/speedtest-routes'));



//app.use('/auditing-utilities', auditingUtilitiesRoutes);



app.use(logger('dev'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false, limit: '10mb' }));





const isLoginEnsured = login.ensureLoggedIn({});
//const isLoginEnsured = login.ensureNotLoggedIn({});     // enable for quick development only

app.use((req, res, next) => {    
    

      
    if (req.user && req.user.creditlist_id) {
        const creditlistId = req.user.creditlist_id;

        // Query the `m_creditlist` table to get the customer name (Company_Name)
        CreditDao.findCreditDetails(creditlistId)
            .then(creditDetails => {
                if (creditDetails && creditDetails.length > 0) {
                    
                    // Set the companyName globally in res.locals
                    res.locals.companyName = creditDetails[0].Company_Name;
                } else {
                    res.locals.companyName = 'Guest';  // Fallback if no details found
                }
                next();
            })
            .catch(err => {
                console.error('Error fetching customer details:', err);
                res.locals.companyName = 'Guest';  // Fallback in case of error
                next();
            });
    } else {
        // If the user is not logged in, set a default guest name
        res.locals.companyName = 'Guest';
        next();
    }
});




app.get('/login', function (req, res) {
    res.render('login', { title: 'Login' });
});

// Rate limit the web login form the same way /api/login is limited, so a single
// IP can't hammer this endpoint with unlimited attempts.
const rateLimit = require('express-rate-limit');
const webLoginLimiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 minutes
    max: 5,
    handler: (req, res) => {
        // login_status is a DB/Sequelize enum restricted to 'success'/'failed' - use
        // 'failed' with a distinguishing failure_reason rather than a value the
        // enum will reject.
        LoginLogDao.create({
            Person_id: null,
            ip_address: req.ip,
            user_agent: req.headers['user-agent'],
            attempted_username: req.body.username,
            login_status: 'failed',
            failure_reason: 'Rate limit exceeded - too many attempts',
            location_code: null,
            created_by: 'SYSTEM'
        }).catch(err => console.error('Error logging rate limit:', err));

        req.flash('error', 'Too many login attempts. Please wait 5 minutes and try again.');
        return res.redirect('/login');
    }
});

app.post('/login', webLoginLimiter, function(req, res, next) {
    passport.authenticate('local', async function(err, user, info) {
        if (err) {
            return next(err);
        }

        if (!user) {
            await logFailedLogin(req, req.body.username, info);
            req.flash('error', info.message);
            return res.redirect('/login');
        }

        req.logIn(user, async function(err) {
            if (err) {
                return next(err);
            }

            // Phones: offer Face ID / fingerprint on the next page (see passkeyOffer).
            // Set after logIn, which starts a fresh session.
            if (isPhone(req) && user.Role !== 'Customer') {
                req.session.offerPasskey = true;
            }

            await completeLogin(req, user, req.body.username, url => res.redirect(url));
        });
    })(req, res, next);
});

// Routes - start
app.get('/', function (req, res) {
    if (!req.isAuthenticated()) {
        return res.sendFile(path.join(__dirname, 'public', 'landing.html'));
    }
    if(req.user.Role === 'Customer') {
        return res.redirect('/home-customer');
    }
    if (req.user.Role === 'Cashier') {
        return res.redirect('/dsm-entry');
    }
    res.redirect(isPhone(req) ? '/m' : '/home');
});

// Installed app's start page (manifest start_url): like '/', but logged-out
// users get the login page instead of the public landing page
app.get('/app', function (req, res) {
    if (!req.isAuthenticated()) {
        return res.redirect('/login');
    }
    res.redirect('/');
});


app.get('/home-customer',isLoginEnsured, function (req, res) { 
    res.redirect('/reports-indiv-customer');
});

app.get('/reports-indiv-customer', isLoginEnsured, function (req, res, next) { 
    const today = new Date();
    
    // Get the first day of the current month
    const firstDay = new Date(today.getFullYear(), today.getMonth(), 1);
    
    // Get the last day of the current month
    const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0);

    // Format the dates to 'yyyy-mm-dd' format for consistency
    const fromClosingDate = firstDay.toISOString().split('T')[0];
    const toClosingDate = lastDay.toISOString().split('T')[0];
    req.body.reportType = 'CreditDetails';
    req.body.caller = 'notpdf';
    req.body.fromClosingDate = fromClosingDate;
    req.body.toClosingDate = toClosingDate;
    

    
    reportsController.getCreditReport(req, res, next);
    
});

app.post('/reports-indiv-customer', isLoginEnsured, function (req, res, next) {    
    req.body.reportType = 'CreditDetails';
    reportsController.getCreditReport(req, res, next);
});

app.post('/api/reports-indiv-customer', function (req, res, next) {    
    req.body.reportType = 'CreditDetails';
    reportsController.getApiCreditReport(req, res, next);
});


app.get('/logout', function (req, res) {
    req.logout(function (err) {
        if (err) { return next(err); }
        // out=1: the login page doesn't auto-start Face ID / fingerprint, or
        // Logout would log straight back in (and a shared phone could never switch user)
        res.redirect('/login?out=1');
    });
});



app.post('/generate-pdf', isLoginEnsured,getPDF);

app.use(security.isNotCustomer());


app.post('/reports-customer', isLoginEnsured, function (req, res, next) {    
    req.body.reportType = 'CreditDetails';
    reportsController.getCreditReport(req, res, next);
});



// app.get('/products', [isLoginEnsured, security.isAdmin()], function (req, res) {
//     let locationCode = req.user.location_code;
//     let products = [];
//     ProductDao.findProducts(locationCode)
//         .then(data => {
//             data.forEach((product) => {
//                 products.push({
//                     id: product.product_id,
//                     name: product.product_name,
//                     unit: product.unit,
//                     qty: product.qty,
//                     price: product.price,
//                     ledger_name: product.ledger_name,
//                     cgst_percent: product.cgst_percent,
//                     sgst_percent: product.sgst_percent,
//                     sku_name: product.sku_name,
//                     sku_number: product.sku_number,
//                     hsn_code: product.hsn_code                   
//                 });
//             });
//             res.render('products', { title: 'Products', user: req.user, products: products, config: config.APP_CONFIGS, });
//         });
// });

// TODO: fix for multiple products
// app.post('/products', [isLoginEnsured, security.isAdmin()], function (req, res) {
//     ProductDao.create(dbMapping.newProduct(req));
//     res.redirect('/products');
// });


// app.put('/product/:id', [isLoginEnsured, security.isAdmin()], function (req, res) {
//     ProductDao.update({
//         product_id: req.params.id,
//         price: req.body.m_product_price,
//         unit: req.body.m_product_unit,
//         ledger_name: req.body.m_product_ledger_name,
//         cgst_percent: req.body.m_product_cgst,
//         sgst_percent: req.body.m_product_sgst
//     }).then(data => {
//         if (data == 1 || data == 0) {
//             res.status(200).send({ message: 'Saved product data successfully.' });
//         } else {
//             res.status(500).send({ error: 'Error while saving data.' });
//         }
//     });
// });

app.put('/disable-user/:id', [isLoginEnsured, security.isAdmin()], async function (req, res) {
    try {
        const check = await masterController.checkCanManageUser(req.user, req.params.id);
        if (!check.ok) return res.status(check.status).send({ error: check.error });
        const data = await PersonDao.disableUser(req.params.id);
        if (data == 1) {
            res.status(200).send({ message: 'User disabled successfully.' });
        } else {
            res.status(500).send({ error: 'Error disabling user.' });
        }
    } catch (err) {
        console.error('Error disabling user:', err);
        res.status(500).send({ error: 'Error disabling user.' });
    }
});

// Disabled users now live on the Users page behind a toggle
app.get('/enable_user', [isLoginEnsured, security.isAdmin()], function (req, res) {
    res.redirect('/users?view=disabled');
});





app.put('/enable-user/:id', [isLoginEnsured, security.isAdmin()], async function (req, res) {
    try {
        const check = await masterController.checkCanManageUser(req.user, req.params.id);
        if (!check.ok) return res.status(check.status).send({ success: false, error: check.error });
        const data = await PersonDao.enableUser(req.params.id);
        if (data == 1) {
            res.status(200).send({ success: true, message: 'User enabled successfully.' });
        } else {
            res.status(400).send({ success: false, error: 'Error enabling user.' });
        }
    } catch (err) {
        console.error('Error enabling user:', err);
        res.status(500).send({ success: false, error: 'Error enabling user.' });
    }
});







// Digital Master - POST route (for saving new digital customers)
app.post('/digital', [isLoginEnsured, security.isAdmin()], function (req, res) {
    // Set card_flag to 'Y' for digital customers
    req.body.card_flag = 'Y';
    CreditDao.create(dbMapping.newDigitalCustomer(req));
    res.redirect('/digital');
});








app.get('/users', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    masterController.renderUsersPage(req, res, { view: req.query.view }).catch(next);
});


app.post('/users', [isLoginEnsured, security.isAdmin()], function (req, res) {
    masterController.createUser(req, res);
});



app.get('/home', isLoginEnsured, function (req, res, next) {
    HomeController.getHomeDataFn(req, res, next); // response returned inside controller
});

app.get('/reports', isLoginEnsured, function (req, res, next) {
    let locationCode = req.user.location_code;
    req.body.reportType = 'CreditDetails';
    let credits = [];
    getLocationConfigValue(locationCode, 'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD', 'N')
        .then(enableCreditExcelDownload => {
            CreditDao.findAll(locationCode)
                .then(data => {
                    data.forEach((credit) => {
                        if (!(credit.card_flag === 'Y')) {  // condition to ignore Digital.
                            credits.push({
                                id: credit.creditlist_id,
                                name: credit.Company_Name
                            });
                        }
                    });

                    res.render('reports', {
                        title: 'Reports',
                        user: req.user,
                        mobileReady: true,
                        credits: credits,
                        enableCreditExcelDownload: enableCreditExcelDownload === 'Y'
                    });

                });
        });
});

app.post('/reports', isLoginEnsured, function (req, res, next) {
    req.body.reportType = 'CreditDetails';
    reportsController.getCreditReport(req, res, next);
});

app.post('/reports/excel', isLoginEnsured, function (req, res, next) {
    req.body.reportType = 'CreditDetails';
    reportsController.exportCreditReportExcel(req, res, next);
});

app.post('/reports-credit-ledger/excel', isLoginEnsured, function (req, res, next) {
    req.body.reportType = 'Creditledger';
    reportsController.exportCreditReportExcel(req, res, next);
});


app.get('/reports-credit-ledger', isLoginEnsured, function (req, res, next) {
    let locationCode = req.user.location_code;
    let credits = [];
    req.body.caller = 'notpdf';
    req.body.reportType = 'Creditledger';

    getLocationConfigValue(locationCode, 'ENABLE_CREDIT_REPORT_EXCEL_DOWNLOAD', 'N')
        .then(enableCreditExcelDownload => {
            CreditDao.findAll(locationCode)
                .then(data => {
                    data.forEach((credit) => {
                        if (!(credit.card_flag === 'Y')) {  // condition to ignore Digital.
                            credits.push({
                                id: credit.creditlist_id,
                                name: credit.Company_Name
                            });
                        }
                    });

                    res.render('reports-credit-ledger', {
                        title: 'Reports',
                        user: req.user,
                        mobileReady: true,
                        credits: credits,
                        enableCreditExcelDownload: enableCreditExcelDownload === 'Y'
                    });

                });
        });
});

app.post('/reports-credit-ledger', isLoginEnsured, function (req, res, next) {
    req.body.reportType = 'Creditledger';
    reportsController.getCreditReport(req, res, next);
});

// Vendor Statement Routes
app.get('/reports-vendor-statement', isLoginEnsured, function (req, res, next) {
    let locationCode = req.user.location_code;
    let suppliers = [];
    req.body.caller = 'notpdf';
    req.body.reportType = 'VendorStatement';

    SupplierDao.findSuppliers(locationCode)
        .then(data => {
            data.forEach((supplier) => {
                suppliers.push({
                    id: supplier.supplier_id,
                    name: supplier.supplier_name
                });
            });

            res.render('reports-vendor-statement', { 
                title: 'Vendor Statement', 
                user: req.user, 
                suppliers: suppliers 
            });
        })
        .catch(err => {
            console.error('Error fetching suppliers:', err);
            res.status(500).render('error', { 
                message: 'Error loading vendor statement page' 
            });
        });
});

app.post('/reports-vendor-statement', isLoginEnsured, function (req, res, next) {
    req.body.reportType = 'VendorStatement';
    reportsController.getSupplierReport(req, res, next);
});


app.get('/reports-digital-recon', isLoginEnsured, function (req, res, next) {
    let locationCode = req.user.location_code;
    let credits = [];
    req.body.caller = 'notpdf';

    // Fetch data asynchronously
    CreditDao.findAll(locationCode)
        .then(data => {
            data.forEach(credit => {
                console.log(`${credit.Company_Name}  ${credit.card_flag}`);
                if (credit.card_flag === 'Y') {
                    credits.push({
                        id: credit.creditlist_id,
                        name: credit.Company_Name
                    });
                }
            });

            // Render the response after processing the credits
            console.log('Processed credits:', credits);
            res.render('reports-digital-recon', {
                title: 'Digital Reconciliation Report',
                user: req.user,
                credits: credits
            });
        })
        .catch(error => {
            // Handle errors gracefully
            console.error('Error fetching credits:', error);
            res.status(500).send('Internal Server Error');
        });
});

app.post('/reports-digital-recon', isLoginEnsured, function (req, res, next) {   
    digitalReconreportsController.getDigitalReconReport(req, res, next);
});

app.post('/digital-recon/manual-match', isLoginEnsured, function (req, res, next) {
    digitalReconreportsController.manualMatch(req, res, next);
});

app.post('/digital-recon/save-difference', isLoginEnsured, function (req, res, next) {
    digitalReconreportsController.saveDifferenceAndMatch(req, res);
});

app.post('/digital-recon/unmatch', isLoginEnsured, function (req, res, next) {
    digitalReconreportsController.unmatch(req, res);
});

app.post('/digital-recon/get-differences', isLoginEnsured, function (req, res, next) {
    digitalReconreportsController.getDifferences(req, res, next);
});

app.post('/digital-recon/excel', isLoginEnsured, function (req, res, next) {
    digitalReconreportsController.exportDigitalReconExcel(req, res, next);
});





// ==========================================
// BANK DEPOSIT RECONCILIATION ROUTES
// Add these routes to app.js
// ==========================================

// GET - Display Bank Deposit Reconciliation Report page
app.get('/reports-bank-deposit-recon', isLoginEnsured, function (req, res, next) {
    req.body.caller = 'notpdf';
    bankDepositReconController.getBankDepositReconReport(req, res, next);
});

// POST - Generate Bank Deposit Reconciliation Report
app.post('/reports-bank-deposit-recon', isLoginEnsured, function (req, res, next) {
    bankDepositReconController.getBankDepositReconReport(req, res, next);
});

// POST - Manual Match
app.post('/bank-deposit-recon/manual-match', isLoginEnsured, function (req, res, next) {
    bankDepositReconController.manualMatch(req, res, next);
});

// POST - Unmatch
app.post('/bank-deposit-recon/unmatch', isLoginEnsured, function (req, res, next) {
    bankDepositReconController.unmatch(req, res, next);
});

app.get('/reports-gst-summary', isLoginEnsured, function (req, res, next) {   
    req.body.caller = 'notpdf';
    gstsummaryreportsController.getgstsummaryReport(req, res, next);
});

app.post('/reports-gst-summary', isLoginEnsured, function (req, res, next) {    
    gstsummaryreportsController.getgstsummaryReport(req, res, next);
});

// Excel export for GST Summary
app.post('/reports-gst-summary/excel', isLoginEnsured, function (req, res, next) {
    gstsummaryreportsController.exportGstSummaryExcel(req, res, next);
});

app.get('/reports-vat', isLoginEnsured, function (req, res, next) {
    req.body.caller = 'notpdf';
    vatReportsController.getVatReport(req, res, next);
});
app.post('/reports-vat', isLoginEnsured, function (req, res, next) {
    vatReportsController.getVatReport(req, res, next);
});
app.post('/reports-vat/excel', isLoginEnsured, function (req, res, next) {
    vatReportsController.exportVatExcel(req, res, next);
});

app.get('/reports-sales-summary', isLoginEnsured, function (req, res, next) {   
    req.body.caller = 'notpdf';
    reportsController.getSalesSummaryReport(req, res, next);
});

app.post('/reports-sales-summary', isLoginEnsured, function (req, res, next) {
    reportsController.getSalesSummaryReport(req, res, next);
});

app.post('/reports-sales-summary/excel', isLoginEnsured, function (req, res, next) {
    reportsController.exportSalesSummaryExcel(req, res, next);
});

app.get('/reports-creditsummary', isLoginEnsured, function (req, res, next) {
    //res.render('reports-creditsummary', { title: 'Credit Summary Reports', user: req.user });
    req.body.toClosingDate = new Date(Date.now());
    req.body.caller = 'notpdf';
    reportsController.getCreditSummaryReport(req, res, next);

});

app.post('/reports-creditsummary', isLoginEnsured, function (req, res, next) {
    reportsController.getCreditSummaryReport(req, res, next);
});

app.post('/reports-creditsummary/excel', isLoginEnsured, function (req, res, next) {
    reportsController.exportCreditSummaryExcel(req, res, next);
});

app.get('/reports-cashflow', isLoginEnsured, function (req, res, next) {
    // ?date=YYYY-MM-DD opens a specific day (linked from the Day Close page)
    const requestedDate = req.query.date;
    req.body.cfclosingDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate || '') ? requestedDate : new Date(Date.now());
    req.body.caller = 'notpdf';
    cashflowReportsController.getCashFlowReport(req, res, next);
});

app.post('/reports-cashflow', isLoginEnsured, function (req, res, next) {
    cashflowReportsController.getCashFlowReport(req, res, next);
});

app.get('/reports-dsr', isLoginEnsured, function (req, res, next) {
    // ?date=YYYY-MM-DD opens a specific day (linked from the Day Close page)
    const requestedDate = req.query.date;
    req.body.fromClosingDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate || '') ? requestedDate : new Date(Date.now());
    req.body.caller = 'notpdf';
    dsrReportsController.getdsrReport(req, res, next);
});

app.post('/reports-dsr', isLoginEnsured, function (req, res, next) {
    dsrReportsController.getdsrReport(req, res, next);
});



app.get('/new-closing', [isLoginEnsured, security.hasPermission('CREATE_SHIFT_CLOSING')], function (req, res, next) {
    HomeController.getNewData(req, res, next);
});


app.post('/new-closing', isLoginEnsured, function (req, res, next) {
    HomeController.saveClosingData(req, res, next);  // response returned inside controller
});

app.post('/new-attendance', isLoginEnsured, function (req, res, next) {
    HomeController.saveAttendanceData(req, res, next);  // response returned inside controller
});

app.delete('/remove-attendance', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    HomeController.deleteAttendanceData(req, res, next);  // response returned inside controller
});

app.post('/new-readings', isLoginEnsured, function (req, res, next) {
    HomeController.saveReadingData(req, res, next);  // response returned inside controller
});

app.delete('/remove-reading', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    HomeController.deleteTxnReading(req, res, next);  // response returned inside controller
});

app.post('/update-closing-reading-time', isLoginEnsured, function(req, res, next) {    
    const updateData = req.body.updateData[0];

    console.log('Route - About to call controller with:', {
        closingId: updateData.closing_id,
        readingTime: updateData.close_reading_time, 
        updatedBy: updateData.updated_by
    });
    

    closingSaveController.txnUpdateClosingReadingTimePromise(
        updateData.closing_id, 
        updateData.close_reading_time, 
        updateData.updated_by
    ).then(data => {
        if (data.error) {
            res.status(500).send({error: data.error});
        } else {
            res.status(200).send({message: 'Reading time updated successfully.', rowsData: data});
        }
    }).catch(err => {
        res.status(500).send({error: 'Error updating reading time: ' + err.toString()});
    });
    
   
});

app.post('/new-2t-sales', isLoginEnsured, function (req, res, next) {
    HomeController.save2TSalesData(req, res, next);  // response returned inside controller
});

app.post('/new-cash-sales', isLoginEnsured, function (req, res, next) {
    HomeController.saveCashSalesData(req, res, next);  // response returned inside controller
});

app.delete('/remove-cash-sale', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnCashSale(req, res, next);  // response returned inside controller
});

app.post('/new-credit-sales', isLoginEnsured, function (req, res, next) {
    HomeController.saveCreditSalesData(req, res, next);  // response returned inside controller
});

app.delete('/remove-credit-sale', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnCreditSale(req, res, next);  // response returned inside controller
});

app.post('/new-digital-sales', isLoginEnsured, function (req, res, next) {
    HomeController.saveDigitalSalesData(req, res, next);  // response returned inside controller
});

app.delete('/remove-digital-sales', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnDigitalSale(req, res, next);  // response returned inside controller
});

app.delete('/remove-digital-sale', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnDigitalSale(req, res, next);  // response returned inside controller
});

app.post('/new-credit-receipts', isLoginEnsured, function (req, res, next) {
    HomeController.saveCreditReceiptsData(req, res, next);  // response returned inside controller
});

app.delete('/remove-credit-receipt', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnCreditReceipt(req, res, next);  // response returned inside controller
});

app.post('/new-employee-advance', isLoginEnsured, function (req, res, next) {
    HomeController.saveEmployeeAdvanceData(req, res, next);  // response returned inside controller
});

app.delete('/remove-employee-advance', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnEmployeeAdvance(req, res, next);  // response returned inside controller
});

app.post('/new-expenses', isLoginEnsured, function (req, res, next) {
    HomeController.saveExpensesData(req, res, next);
});

app.delete('/remove-expense', isLoginEnsured, function (req, res, next) {
    HomeController.deleteTxnExpense(req, res, next);  // response returned inside controller
});

app.post('/new-denoms', isLoginEnsured, function (req, res, next) {
    HomeController.saveDenomsData(req, res, next);  // response returned inside controller
});

app.get('/edit-draft-closing', isLoginEnsured, function (req, res, next) {
    ClosingEditController.getDataToEdit(req, res, next, false);  // response returned inside controller
});

// Cashier Shift Summary PDF (tkt #485) - Summary tab button
app.get('/closing/:closingId/summary-pdf', isLoginEnsured, function (req, res, next) {
    require('./controllers/shift-summary-pdf-controller').getShiftSummaryPdf(req, res, next);
});

app.post('/close-closing', [isLoginEnsured, security.hasPermission('CLOSE_SHIFT_CLOSE')], function (req, res, next) {
    ClosingEditController.closeData(req, res, next);  // response returned inside controller
});

app.delete('/delete-closing', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    ClosingDeleteController.deleteClosingRecord(req, res, next);  // response returned inside controller
});

app.get('/deleted-closings', [isLoginEnsured, security.isSuperUser()], function (req, res, next) {
    ClosingDeleteController.getDeletedClosings(req, res, next);
});

app.get('/location-usage-matrix', [isLoginEnsured, security.isSuperUser()], function (req, res, next) {
    LocationUsageController.getLocationUsageMatrix(req, res, next);
});

app.post('/restore-closing', [isLoginEnsured, security.isSuperUser()], function (req, res, next) {
    ClosingDeleteController.restoreClosing(req, res, next);
});

app.get('/get-excess-shortage', isLoginEnsured, function (req, res, next) {
    HomeController.getExcessShortage(req, res, next);
});

app.get('/excess-shortage-breakdown', isLoginEnsured, function (req, res, next) {
    HomeController.getExcessShortageBreakdown(req, res, next);
});

// Reopen shift closing
app.post('/reopen-shift', isLoginEnsured, function (req, res, next) {
    ClosingEditController.reopenShift(req, res, next);
});



app.get('/api/shift-products/:closingId', (req, res) => {
    
    
    const closingId = req.params.closingId;
    txnController.shiftProductsPromise(closingId)
        .then(products => {
            console.log('Database returned:', products);
            res.json(products);
        })
        .catch(err => {
            console.error('Database error:', err);
            res.json([]);
        });
});





// REPLACE the testing routes in app.js with this:
app.post('/test-switch-role', isLoginEnsured, function(req, res, next) {
    // Only allow if user is originally SuperUser
    if (req.user.Role === 'SuperUser' || req.user.originalRole === 'SuperUser') {
        if (!req.user.originalRole) {
            req.user.originalRole = req.user.Role;  // Save in user object
            req.session.originalRole = req.user.Role;  // Also save in session for persistence
        }
        req.user.Role = req.body.testRole;
        if (req.session.user) {
            req.session.user.Role = req.body.testRole;
            req.session.user.originalRole = req.user.originalRole;  // Keep original in session
        }
        console.log(`Role switched to: ${req.body.testRole}`);
    }
    res.redirect('back');
});

app.get('/test-reset-role', isLoginEnsured, function(req, res, next) {
    if (req.user.originalRole || req.session.originalRole) {
        const originalRole = req.user.originalRole || req.session.originalRole;
        req.user.Role = originalRole;
        if (req.session.user) {
            req.session.user.Role = originalRole;
            delete req.session.user.originalRole;
        }
        delete req.user.originalRole;
        delete req.session.originalRole;
        console.log(`Role reset to: ${originalRole}`);
    }
    res.redirect('back');
});


app.get('/cashflow', isLoginEnsured, function (req, res, next) {
    cashflowController.getCashFlowEntry(req, res, next);
});

app.post('/cashflow', [isLoginEnsured, security.hasPermission('GENERATE_DAY_CLOSE')], function (req, res, next) {
    cashflowController.triggerCashSalesByDate(req, res, next);
});

app.delete('/cashflow', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    cashflowController.deleteCashFlowClosing(req, res, next);  // response returned inside controller
});

app.delete('/remove-cashflow-txn', isLoginEnsured, function (req, res, next) {
    cashflowController.deleteCashFlow(req, res, next);
});

app.post('/save-cashflow-txns', isLoginEnsured, function (req, res, next) {
    cashflowController.saveCashflowTxnData(req, res, next);
});

// Reclassify a manually entered Day Close line to another type
app.patch('/cashflow-txn/:id/reclassify', [isLoginEnsured, security.hasPermission('RECLASSIFY_CASHFLOW')], function (req, res, next) {
    cashflowController.reclassifyCashflowTxn(req, res, next);
});

// Day Close Cash Receipt lines -> customer credit receipts
app.post('/save-cashflow-receipts', isLoginEnsured, function (req, res, next) {
    cashflowController.saveDayCloseReceipts(req, res, next);
});

app.delete('/remove-cashflow-receipt', isLoginEnsured, function (req, res, next) {
    cashflowController.deleteDayCloseReceipt(req, res, next);
});

// Day Close salary lines -> employee ledger entries
app.post('/save-cashflow-employee-entries', isLoginEnsured, function (req, res, next) {
    cashflowController.saveDayCloseEmployeeEntries(req, res, next);
});

app.delete('/remove-cashflow-employee-entry', isLoginEnsured, function (req, res, next) {
    cashflowController.deleteDayCloseEmployeeEntry(req, res, next);
});

app.post('/save-cashflow-denoms', isLoginEnsured, function (req, res, next) {
    cashflowController.saveCashflowDenomsData(req, res, next);
});

app.get('/cashflowhome', isLoginEnsured, function (req, res) {
    cashflowController.getCashFlowHome(req, res);
});

app.post('/close-cashflow', [isLoginEnsured, security.hasPermission('CLOSE_DAY_CLOSE')], function (req, res, next) {
    cashflowController.closeData(req, res, next);  // response returned inside controller
});

// Reopen cashflow closing
app.post('/reopen-cashflow', isLoginEnsured, function (req, res, next) {
    cashflowController.reopenCashflow(req, res, next);
});

app.get('/tankreceipts', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    tankReceiptController.getTankReceipts(req, res, next);    // response returned inside controller
});


app.get('/edit-draft-tankrcpt', isLoginEnsured, function (req, res, next) {
    decantEditController.getDataToEdit(req, res, next);  // response returned inside controller
});


app.post('/close-receipt', isLoginEnsured, function (req, res, next) {
    tankReceiptController.closeData(req, res, next);
});

app.get('/new-decant', isLoginEnsured, function (req, res) {
    tankReceiptController.getNewData(req, res);
});

app.post('/new-decant', isLoginEnsured, function (req, res, next) {
    tankReceiptController.saveTankReceipts(req, res, next);  // response returned inside controller
});

app.post('/new-decant-lines', isLoginEnsured, function (req, res, next) {
    tankReceiptController.saveDecantLines(req, res, next);  // response returned inside controller
});

app.delete('/remove-decant-line', isLoginEnsured, function (req, res, next) {
    tankReceiptController.deleteDecantLines(req, res, next);
});

app.delete('/delete-tankReceipt', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    tankReceiptController.deleteTankReceipts(req, res, next);
});

app.get('/truck-load', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.getTruckData(req, res, next);  // response returned inside controller
});

app.post('/truck-load', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.saveTruckData(req, res, next);  // response returned inside controller
});

app.delete('/delete-truckload', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.deleteTruckLoad(req, res, next);
});

app.get('/truck-expense', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.getTruckExpenseData(req, res, next);  // response returned inside controller
});

app.post('/truck-expense', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.saveTruckExpenseData(req, res, next);  // response returned inside controller
});

app.delete('/delete-truckexpense', [isLoginEnsured, security.isAdmin()], function (req, res, next) {
    truckLoadController.deleteTruckExpense(req, res, next);
});

app.get('/utilities', isLoginEnsured, function (req, res) {
    utilitiesController.get(req, res);    // response returned inside controller
});

app.get('/density', isLoginEnsured, function (req, res) {
    utilitiesController.getDensity(req, res);    // response returned inside controller
});

app.get('/dip-chart', isLoginEnsured, function (req, res) {
    utilitiesController.getDipChart(req, res);    // response returned inside controller
});

app.post('/tally-export', isLoginEnsured, function (req, res) {
    utilitiesController.getTallyExport(req, res);    // response returned inside controller
});

// Financial year ZIP export
app.post('/tally/export-range', isLoginEnsured, function (req, res) {
    utilitiesController.getTallyExportRange(req, res);
});

// Generate Daybook
app.post('/tally/generate-daybook', isLoginEnsured, function (req, res) {
    utilitiesController.generateDaybook(req, res);
});



app.get('/charts', isLoginEnsured, function (req, res) {
    res.render('charts', { user: req.user, location: req.user.location_code });    // response returned inside controller
});

// app.get('/charts/:id', isLoginEnsured, function (req, res) {
//     dashBoardController.getCharatData(req, res);    // response returned inside controller
// });
// routes - end

// Add these routes with your other route definitions
app.get('/tank-dip', isLoginEnsured, function(req, res, next) {
    tankDipController.getTankDipEntry(req, res, next);
});

app.post('/tank-dip', isLoginEnsured, function(req, res, next) {
    tankDipController.saveTankDipData(req, res, next);
});

app.delete('/tank-dip', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    tankDipController.deleteTankDip(req, res, next);
});

// app.get('/tank-dip/search', isLoginEnsured, function(req, res, next) {
//     tankDipController.searchDips(req, res, next);
// });

app.get('/tank-dip/validate', isLoginEnsured, function(req, res) {
    tankDipController.validateDip(req, res);
});

app.get('/tank-dip/details', isLoginEnsured, function(req, res, next) {
    tankDipController.getDipDetails(req, res, next);
});

// Tank Dip Search Page
app.get('/tank-dip/search', [isLoginEnsured], tankDipController.searchDipPage);

// Tank Dip Search Results
app.post('/tank-dip/search', [isLoginEnsured], tankDipController.searchDipResults)


app.post('/pumps', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    pumpController.savePump(req, res, next);
});

app.put('/pumps/:id', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    console.log('User attempting pump update:', req.user);
    pumpController.updatePump(req, res, next);
});

app.get('/pump-master', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    pumpController.getPumpMaster(req, res, next);
});

app.put('/pumps/:id/deactivate', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    pumpController.deactivatePump(req, res, next);
});

app.post('/pump-tanks', [isLoginEnsured, security.isAdmin()], function(req, res, next) {
    pumpController.savePumpTank(req, res, next);
});

app.get('/pump-tanks/validate', [isLoginEnsured, security.isAdmin()], function(req, res) {
    pumpController.validatePumpTank(req, res);
});




// Lubes Invoice routes
app.get('/lubes-invoice-home', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getLubesInvoiceHome(req, res, next);
});

app.get('/lubes-invoice/new', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.createNewInvoice(req, res, next);
});

app.get('/lubes-invoice', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getLubesInvoiceEntry(req, res, next);
});

app.post('/lubes-invoice/save', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.saveLubesInvoice(req, res, next);
});

app.get('/lubes-invoice/delete', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.deleteLubesInvoice(req, res, next);
});

app.get('/lubes-invoice/close', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.finishInvoice(req, res, next);
});

app.get('/lubes-invoice/lines', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getLubesInvoiceLines(req, res, next);
});

app.get('/lubes-invoice/historical-data', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getHistoricalData(req, res, next);
});

// Get suppliers with effective dates for client-side filtering
app.get('/lubes-invoice/suppliers-with-dates', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getSuppliersWithDates(req, res, next);
});

// Get suppliers active on a specific date (alternative server-side approach)
app.get('/lubes-invoice/suppliers-active-on-date', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getSuppliersActiveOnDate(req, res, next);
});

// Lube Invoice PDF Upload
app.get('/lubes-invoice/upload', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.getUploadPage(req, res, next);
});
app.post('/lubes-invoice/parse-pdf', isLoginEnsured, lubeInvoiceUpload.single('lubeInvoicePdf'), function(req, res, next) {
    lubesInvoiceController.parseLubeInvoicePdf(req, res, next);
});
app.post('/lubes-invoice/:id/attachments', isLoginEnsured, function(req, res, next) {
    lubeInvoiceAttachmentUpload.single('file')(req, res, function(err) {
        if (err) {
            const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (10 MB maximum).' : err.message;
            return res.status(400).json({ success: false, message });
        }
        lubesInvoiceController.uploadAttachment(req, res, next);
    });
});
// Read a supplier's PDF invoice into the purchase screen (nothing saved)
app.post('/lubes-invoice/read-pdf', isLoginEnsured, function(req, res, next) {
    lubeInvoiceAttachmentUpload.single('file')(req, res, function(err) {
        if (err) {
            const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (10 MB maximum).' : err.message;
            return res.status(400).json({ success: false, message });
        }
        lubesInvoiceController.readInvoicePdf(req, res, next);
    });
});
app.post('/lubes-invoice/:id/attachments/:docId/remove', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.removeAttachment(req, res, next);
});
app.post('/lubes-invoice/save-from-pdf', isLoginEnsured, function(req, res, next) {
    lubesInvoiceController.saveLubeInvoiceFromPdf(req, res, next);
});


// Get suppliers list
app.get('/suppliers', [isLoginEnsured, security.isAdmin()], function (req, res) {
    Promise.all([
        supplierController.findSuppliers(req.user.location_code),
        supplierController.findBanksByLocation(req.user.location_code)
    ]).then(([suppliers, banks]) => {
        res.render('suppliers', {
            title: 'Suppliers',
            mobileReady: true,
            user: req.user,
            suppliers: suppliers,
            banks: banks
        });
    }).catch(err => {
        console.error('Error fetching suppliers:', err);
        res.status(500).render('error', {
            message: 'Error fetching suppliers'
        });
    });
});

// Create new supplier
app.post('/suppliers', [isLoginEnsured, security.isAdmin()], function (req, res) {
    const newSupplier = dbMapping.newSupplier(req);
    
    SupplierDao.findSupplierByName(newSupplier.supplier_name, newSupplier.location_code).then(
        (data) => {
            if (data && data.length > 0) {
                Promise.all([
                    supplierController.findSuppliers(newSupplier.location_code),
                    supplierController.findBanksByLocation(newSupplier.location_code)
                ]).then(([suppliers, banks]) => {
                    res.status(400).render('suppliers', {
                        title: 'Suppliers',
                        mobileReady: true,
                        user: req.user,
                        suppliers: suppliers,
                        banks: banks,
                        messages: { warning: msg.WARN_SUPPLIER_DUPLICATE }
                    });
                });
            } else {
                SupplierDao.create(newSupplier).then(() => {
                    res.redirect('/suppliers');
                }).catch(err => {
                    console.error('Error creating supplier:', err);
                    res.status(500).render('error', { 
                        message: 'Error creating supplier' 
                    });
                });
            }
        }
    ).catch(err => {
        console.error('Error checking supplier existence:', err);
        res.status(500).render('error', {
            message: 'Error processing supplier creation'
        });
    });
});

// Update existing supplier
app.put('/suppliers/:id', [isLoginEnsured, security.isAdmin()], function (req, res) {
    supplierController.findById(req.params.id).then(existing => {
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Supplier not found' });
        }
        supplierController.updateSupplier({
            id: req.params.id,
            name: req.body.name,
            shortName: req.body.shortName,
            gstin: req.body.gstin,
            address: req.body.address,
            remittanceBankId: req.body.remittanceBankId
        }, req.user.username).then(() => {
            res.json({ success: true });
        }).catch(err => {
            console.error('Error updating supplier:', err);
            res.status(500).json({ success: false, message: 'Error updating supplier' });
        });
    }).catch(err => {
        console.error('Error checking supplier existence:', err);
        res.status(500).json({ success: false, message: 'Error updating supplier' });
    });
});

// Enable/disable supplier routes
app.post('/suppliers/disable/:id', [isLoginEnsured, security.isAdmin()], function (req, res) {
    SupplierDao.disableSupplier(req.params.id, req.user.username)
        .then(() => {
            res.json({ success: true });
        })
        .catch(err => {
            console.error('Error disabling supplier:', err);
            res.status(500).json({ 
                success: false, 
                message: 'Error disabling supplier' 
            });
        });
});

app.post('/suppliers/enable/:id', [isLoginEnsured, security.isAdmin()], function (req, res) {
    SupplierDao.enableSupplier(req.params.id, req.user.username)
        .then(() => {
            res.json({ success: true });
        })
        .catch(err => {
            console.error('Error enabling supplier:', err);
            res.status(500).json({ 
                success: false, 
                message: 'Error enabling supplier' 
            });
        });
});

// View disabled suppliers
app.get('/enable-supplier', [isLoginEnsured, security.isAdmin()], function (req, res) {
    supplierController.findDisabledSuppliers(req.user.location_code).then(data => {
        res.render('enable-supplier', { 
            title: 'Enable Supplier', 
            user: req.user, 
            suppliers: data 
        });
    }).catch(err => {
        console.error('Error fetching disabled suppliers:', err);
        res.status(500).render('error', { 
            message: 'Error fetching disabled suppliers' 
        });
    });
});

app.get('/api/vehicles/:creditListId', HomeController.getVehiclesByCreditId);




app.get('/select-location', isLoginEnsured, async function (req, res) {
    try {
        const personId = req.user.Person_id;
        
        // SuperUsers always get access to all locations (backward compatibility)
        if (req.user.Role === 'SuperUser') {
            const activeLocations = await LocationDao.findActiveLocations();
            const availableLocations = activeLocations.map(loc => ({
                location_code: loc.location_code,
                location_name: loc.location_name,
                company_name: loc.company_name,
                place: loc.place
            }));
            return res.render('select-location', {
                title: 'Select Location',
                locations: availableLocations,
                selectedLocation: req.user.location_code,
                isSuperUser: true,
                showSnapshot: true
            });
        }
        
        // For non-SuperUsers, check their accessible locations
        const userLocations = await PersonDao.getUserAccessibleLocationsWithNames(personId);
        
        // If user has only one location, redirect to home
        if (userLocations.length <= 1) {
            return res.redirect(isPhone(req) ? '/m' : '/home');
        }
        
        // Regular users see only their accessible locations
        const availableLocations = userLocations.map(loc => ({
            location_code: loc.location_code,
            location_name: loc.location_name,
            company_name: loc.company_name,
            place: loc.place,
            role: loc.role,
            access_type: loc.access_type,
            source: loc.source
        })).sort((a, b) => a.location_name.localeCompare(b.location_name));

        // Render the select-location view with the available locations
        res.render('select-location', {
            title: 'Select Location',
            locations: availableLocations,
            selectedLocation: req.user.location_code,
            userLocations: userLocations,
            isSuperUser: false,
            showSnapshot: req.user.Role === 'PowerUser'
        });
    } catch (error) {
        console.error("Error fetching user locations:", error);
        res.status(500).send("An error occurred while fetching locations.");
    }
});

// Fetched by the Select Location tiles after render so the page isn't held up by the activity scan
app.get('/select-location/usage', isLoginEnsured, async function (req, res) {
    try {
        let rows = await LocationDao.getLastStaffActivity();
        if (req.user.Role !== 'SuperUser') {
            const userLocations = await PersonDao.getUserAccessibleLocationsWithNames(req.user.Person_id);
            const allowed = new Set(userLocations.map(loc => loc.location_code));
            rows = rows.filter(row => allowed.has(row.location_code));
        }
        res.json(rows);
    } catch (error) {
        console.error("Error fetching location usage:", error);
        res.status(500).json([]);
    }
});

// Shift / day-close snapshot on the tiles, for support staff checking whether bunks are using PetroMath
app.get('/select-location/snapshot', isLoginEnsured, async function (req, res) {
    try {
        if (!['SuperUser', 'PowerUser'].includes(req.user.Role)) return res.json([]);
        let rows = await LocationDao.getLocationSnapshot();
        if (req.user.Role !== 'SuperUser') {
            const userLocations = await PersonDao.getUserAccessibleLocationsWithNames(req.user.Person_id);
            const allowed = new Set(userLocations.map(loc => loc.location_code));
            rows = rows.filter(row => allowed.has(row.location_code));
        }
        res.json(rows);
    } catch (error) {
        console.error("Error fetching location snapshot:", error);
        res.status(500).json([]);
    }
});

app.post('/select-location', isLoginEnsured, async function (req, res) {
    try {
        const personId = req.user.Person_id;
        const selectedLocationCode = req.body.location;
        
        // Verify user has access to the selected location
        const userLocations = await PersonDao.getUserAccessibleLocationsWithNames(personId);
        const hasAccess = userLocations.some(loc => loc.location_code === selectedLocationCode) || 
                         req.user.Role === 'SuperUser';
        
        if (!hasAccess) {
            return res.status(403).send("You don't have access to this location.");
        }
        
        // Find the role for this location
        let newRole = req.user.Role; // Default to current role
        if (req.user.Role !== 'SuperUser') {
            const locationAccess = userLocations.find(loc => loc.location_code === selectedLocationCode);
            if (locationAccess) {
                newRole = locationAccess.role;
            }
        }
        
        // Update user session with new location and role
        req.user.location_code = selectedLocationCode;
        req.user.Role = newRole;
        req.session.selectedLocation = selectedLocationCode;
        req.session.selectedRole = newRole;

        // Load service tier for the new location
        const locationStatus = await LocationDao.isLocationActive(selectedLocationCode);
        req.user.service_tier = locationStatus.service_tier || 'standard';

        // Reload menus for new location/role
        const menus = await MenuAccessDao.getAllowedMenusForUser(newRole, selectedLocationCode);
        req.user.allowedMenus = menus.map(m => m.menu_code);
        req.user.menuDetails = menus;

        // Clear any cached menu data so it gets refreshed for new location/role
        if (process.env.NODE_ENV === 'development' && process.env.SKIP_LOGIN === 'true') {
            req.session.menuCacheCleared = true; // Signal to bypass to refresh menus
        }

        console.log(`User ${req.user.User_Name} switched to location ${selectedLocationCode} with role ${newRole}`);

        // Redirect to home or dashboard after selecting the location
        res.redirect(isPhone(req) ? '/m' : '/home');
    } catch (error) {
        console.error("Error processing location selection:", error);
        res.status(500).send("An error occurred while processing your request.");
    }
});

// SuperUser "Preview As" — lets a SuperUser see the app exactly as another Role+Location
// would (menu access and hasPermission checks are both Role+Location scoped, not per-person,
// so this reproduces what a real user at that location sees without touching their account).
// Allowed while already previewing too, so it can be used to switch target or to exit.
function isSuperUserOrPreviewing(req, res, next) {
    if ((req.user && req.user.Role === 'SuperUser') || (req.session && req.session.previewOriginal)) {
        return next();
    }
    res.status(403).send('You do not have access to this page.');
}

app.get('/preview-as', isLoginEnsured, isSuperUserOrPreviewing, async function (req, res) {
    try {
        const allRoles = await MenuManagementDao.getAllRoles();
        const roles = allRoles.filter(r => r.role_name !== 'SuperUser');
        const locations = await LocationDao.findActiveLocations();

        res.render('preview-as', {
            title: 'Preview As',
            roles: roles,
            locations: locations,
            isPreviewing: !!req.session.previewOriginal,
            previewMeta: req.session.previewMeta || null
        });
    } catch (error) {
        console.error("Error loading preview-as page:", error);
        res.status(500).send("An error occurred while loading the preview page.");
    }
});

app.post('/preview-as', isLoginEnsured, isSuperUserOrPreviewing, async function (req, res) {
    try {
        const { role, location } = req.body;

        if (!role || !location) {
            return res.status(400).send('Role and location are required.');
        }
        if (role === 'SuperUser') {
            return res.status(400).send('Cannot preview as SuperUser.');
        }

        // Capture the real identity only once, so switching the preview target mid-preview
        // doesn't overwrite it with a previously-previewed role/location.
        if (!req.session.previewOriginal) {
            req.session.previewOriginal = {
                Role: req.user.Role,
                location_code: req.user.location_code,
                isAdmin: req.user.isAdmin,
                allowedMenus: req.user.allowedMenus,
                menuDetails: req.user.menuDetails,
                service_tier: req.user.service_tier
            };
        }

        const locationStatus = await LocationDao.isLocationActive(location);
        const menus = await MenuAccessDao.getAllowedMenusForUser(role, location);

        req.user.Role = role;
        req.user.location_code = location;
        req.user.isAdmin = security.isAdminChk({ Role: role });
        req.user.allowedMenus = menus.map(m => m.menu_code);
        req.user.menuDetails = menus;
        req.user.service_tier = locationStatus.service_tier || 'standard';

        req.session.previewMeta = {
            role: role,
            location: location,
            startedAt: (req.session.previewMeta && req.session.previewMeta.startedAt) || new Date()
        };

        // req.user.User_Name/Person_id stay the real SuperUser's throughout preview, so
        // existing route/login logging still attributes activity to them, not the target role.
        console.log(`[PREVIEW] ${req.user.User_Name} previewing as role=${role} location=${location}`);

        res.redirect('/home');
    } catch (error) {
        console.error("Error starting preview:", error);
        res.status(500).send("An error occurred while starting preview.");
    }
});

app.post('/preview-as/exit', isLoginEnsured, isSuperUserOrPreviewing, async function (req, res) {
    try {
        if (req.session.previewOriginal) {
            const original = req.session.previewOriginal;
            req.user.Role = original.Role;
            req.user.location_code = original.location_code;
            req.user.isAdmin = original.isAdmin;
            req.user.allowedMenus = original.allowedMenus;
            req.user.menuDetails = original.menuDetails;
            req.user.service_tier = original.service_tier;

            console.log(`[PREVIEW] ${req.user.User_Name} exited preview mode`);

            delete req.session.previewOriginal;
            delete req.session.previewMeta;
        }
        res.redirect('/home');
    } catch (error) {
        console.error("Error exiting preview:", error);
        res.status(500).send("An error occurred while exiting preview.");
    }
});

// error handler - start.
app.use(function (req, res, next) {
    next(createError(403));
});

app.use(function (err, req, res, next) {
    // set locals, only providing error in development
    res.locals.message = err.message;
    res.locals.error = req.app.get('env') === 'development' ? err : {};

    // render the error page
    res.status(err.status || 500);
    // Failed before the session loaded (body parse error, session store
    // timeout): the layout's flash messages need a session, so keep it plain
    if (!req.session) {
        console.error(`${req.method} ${req.originalUrl} failed before session:`, err.message);
        return res.send('<h3>Something went wrong. Please try again in a moment.</h3>');
    }
    res.render('error');
});
// error handler - end.

// port - start

app.listen(process.env.SERVER_PORT, function () {
    console.log('Express server listening on port ' + process.env.SERVER_PORT);
});

getBrowser().then(() => console.log('Browser is ready for use.')); // used for PDF Generation.





// port - end
module.exports = app;
// app configurations - end

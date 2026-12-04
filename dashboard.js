// ============================================================
// RND STAKING PLATFORM - DASHBOARD.JS (v13, 2026 redesign)
// ============================================================
// Same Firebase project, same database paths, same field names.
//
// FIXES in v13
// 1. DAILY RELEASE
//    - Date now comes from Firebase SERVER time in India time (IST).
//      Before, it used the phone's clock: changing the phone date
//      could release many days of RND early.
//    - Days are re-calculated INSIDE the transaction, so two open
//      tabs / two devices can never release the same day twice.
//    - Each package now remembers its own lastReleaseDate. A newly
//      bought package no longer receives "missed days" from before
//      it was purchased. Old packages continue exactly from the
//      user's existing lastReleaseDate (nothing lost, nothing doubled).
//    - Release transaction IDs are fixed per package per day
//      (rel_<package>_<date>) = duplicate-proof.
//    - The release transaction runs only when something is due
//      (once a day), not on every dashboard visit.
// 2. REFERRAL COMMISSION RETRY
//    - Sponsors are found with small reads (no full user downloads),
//      including old 8-character referral codes that the old code
//      could not resolve (one cause of "commission breaks for some users").
//    - Each level is credited with ONE atomic multi-path write
//      (wallet + earnings + team business + history together) instead
//      of a transaction on the sponsor's whole record, which often
//      failed for large/busy accounts.
//    - Fixed per-level IDs (comm_<package>_L<level>) are checked first,
//      so a level is never paid twice. A temporary error leaves the
//      package in a retryable state (it is not marked processed).
// 3. FIREBASE COST
//    - Before: the whole user record (all packages + ALL transactions)
//      was downloaded about 6 times per dashboard visit, and the
//      settings node could be written by users.
//    - Now: small field reads, packages once, latest 6 transactions,
//      and 5 tiny live listeners (the 4 wallets + locked RND) that are
//      removed when the page closes.
// 4. NEW: Swap Wallet (USDT) card. Missing field = 0 (no migration).
// 5. Removed the unused dashboard transfer code (Send Money lives on
//    transfer.html, which will be fixed in its own step).
// v13.1: "Recent Transactions" card removed from the dashboard
//    (the full list is on transactions.html). Nothing else changed.
// v13.2: Welcome chips show "Day N" (as the old dashboard), days since the
//    ID was created and days since the first package (India date).
// v13.3: "Total Stake" is now added up from the user's packages (active +
//    completed, refunded/cancelled not counted) — exactly like the Invoice
//    page. Before, it showed the stored totalStake field, which was too low
//    on some accounts. Display only; nothing is written to the database.
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import {
    getDatabase, ref, get, update, runTransaction, onValue,
    query, orderByChild, orderByKey, equalTo, limitToLast, limitToFirst,
    startAt, endAt, increment
} from "firebase/database";

// ============================================================
// FIREBASE CONFIG (unchanged)
// ============================================================
const firebaseConfig = {
    apiKey: "AIzaSyAz-TLmOhiy-_vHHmIjW8gyIOqTR_PT9o0",
    authDomain: "rnd2-70080.firebaseapp.com",
    databaseURL: "https://rnd2-70080-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "rnd2-70080",
    storageBucket: "rnd2-70080.firebasestorage.app",
    messagingSenderId: "468625887938",
    appId: "1:468625887938:web:5cb4ddbcf31b6fc0a4615b",
    measurementId: "G-ELVJD5NQKB"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

const DOMAIN = "https://staking.randigital.in";
const REGISTER_URL = `${DOMAIN}/register.html`;
const RELEASE_TIMEZONE = 'Asia/Kolkata';

// ============================================================
// SETTINGS
// ============================================================
const COMMISSION_LEVELS = [
    { level: 1, percent: 0.08 },
    { level: 2, percent: 0.04 },
    { level: 3, percent: 0.02 },
    { level: 4, percent: 0.01 },
    { level: 5, percent: 0.01 }
];
const COMMISSION_STALE_MS = 2 * 60 * 1000;

// Same thresholds as the Rank Reward page (rank title = Team Business only)
const RANK_LEVELS = [
    { rank: 'Member', minBusiness: 0 },
    { rank: 'Executive', minBusiness: 3000 },
    { rank: 'Senior Executive', minBusiness: 10000 },
    { rank: 'Manager', minBusiness: 25000 },
    { rank: 'Senior Manager', minBusiness: 50000 },
    { rank: 'Diamond', minBusiness: 100000 }
];

// Small profile fields read individually (never the whole user record)
const PROFILE_FIELDS = [
    'uid', 'name', 'email', 'username', 'referralCode', 'referredBy', 'banned', 'createdAt',
    'depositWallet', 'referralWallet', 'swapWallet', 'rndWallet', 'lockedRND', 'totalReleased',
    'totalStake', 'teamBusiness', 'totalReferrals', 'referralEarnings',
    'level1Earnings', 'level2Earnings', 'level3Earnings', 'level4Earnings', 'level5Earnings',
    'teamStructure', 'lastReleaseDate'
];
const LIVE_FIELDS = ['depositWallet', 'referralWallet', 'swapWallet', 'rndWallet', 'lockedRND'];
const RECENT_TX_LIMIT = 6;

// ============================================================
// STATE
// ============================================================
let rndPrice = 1;
let serverOffset = 0;
let currentUserId = null;
let profile = {};
let packages = {};
let liveUnsubs = [];
let loadStarted = false;
let releaseInProgress = false;
let commissionInProgress = false;

// ============================================================
// HELPERS
// ============================================================
const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function round(value, dp) {
    const f = Math.pow(10, dp);
    return Math.round((num(value) + Number.EPSILON) * f) / f;
}
const round2 = (v) => round(v, 2);
const round8 = (v) => round(v, 8);

function fmt(value, dp) {
    return num(value).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
const fmtUsd = (v) => '$' + fmt(v, 2);
const fmtRnd = (v) => fmt(v, 4);

function isValidFirebaseKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 128 && !/[.#$\[\]\/]/.test(key);
}

function randomId() {
    return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function showToast(message, type = 'success') {
    const container = $('toastContainer');
    if (!container) return;
    const icons = {
        success: 'bi-check-circle-fill text-success',
        error: 'bi-exclamation-triangle-fill text-danger',
        info: 'bi-info-circle-fill text-info',
        warning: 'bi-exclamation-circle-fill text-warning'
    };
    const kind = icons[type] ? type : 'info';
    const toast = document.createElement('div');
    toast.className = `toast-custom ${kind}`;
    toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const icon = document.createElement('i');
    icon.className = 'bi ' + icons[kind];
    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = String(message);
    toast.append(icon, msg);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 5000);
}

function getGreeting() {
    const h = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: RELEASE_TIMEZONE }).format(new Date(serverNow())));
    if (h < 12) return 'Good Morning';
    if (h < 17) return 'Good Afternoon';
    return 'Good Evening';
}

function calculateRank(teamBusiness) {
    const business = num(teamBusiness);
    let current = RANK_LEVELS[0];
    for (const level of RANK_LEVELS) if (business >= level.minBusiness) current = level;
    return current.rank;
}

// ============================================================
// SERVER TIME + INDIA DATE (release dates never depend on the phone clock)
// ============================================================
function serverNow() {
    return Date.now() + serverOffset;
}

function initServerOffset() {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        let off = null;
        off = onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
            serverOffset = num(snap.val());
            finish();
            if (off) { off(); off = null; }
        }, finish);
        if (done && off) { off(); off = null; }
        setTimeout(finish, 4000);
    });
}

const IST_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
    timeZone: RELEASE_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});

function dateKey(ms) {
    // en-CA gives YYYY-MM-DD
    return IST_DATE_FMT.format(new Date(ms));
}

function todayKey() {
    return dateKey(serverNow());
}

function isDateKey(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function daysBetween(fromKey, toKey) {
    if (!isDateKey(fromKey) || !isDateKey(toKey)) return 0;
    const a = Date.parse(fromKey + 'T00:00:00Z');
    const b = Date.parse(toKey + 'T00:00:00Z');
    return Math.round((b - a) / 86400000);
}

function addDays(key, n) {
    const d = new Date(Date.parse(key + 'T00:00:00Z') + n * 86400000);
    return d.toISOString().slice(0, 10);
}

function formatDateTime(ts) {
    const n = num(ts);
    if (!n) return '';
    return new Intl.DateTimeFormat('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: RELEASE_TIMEZONE
    }).format(new Date(n));
}

// ============================================================
// SMALL READ HELPERS
// ============================================================
async function readSmall(path) {
    const snap = await get(ref(db, path));
    return snap.exists() ? snap.val() : null;
}

async function readProfile(uid) {
    const values = await Promise.all(PROFILE_FIELDS.map((f) => readSmall(`users/${uid}/${f}`)));
    const out = {};
    PROFILE_FIELDS.forEach((f, i) => { if (values[i] !== null) out[f] = values[i]; });
    return out;
}

async function fetchLiveRate() {
    try {
        const v = await readSmall('settings/rate');
        if (num(v) > 0) rndPrice = num(v);
    } catch (err) {
        console.warn('Rate read failed:', err);
    }
    return rndPrice;
}

// ============================================================
// SIDEBAR / MENU
// ============================================================
const sidebarPanel = $('sidebarPanel');
const sidebarOverlay = $('sidebarOverlay');
const sidebarToggle = $('sidebarToggle');

function openSidebar() {
    sidebarPanel?.classList.add('open');
    sidebarOverlay?.classList.add('active');
    sidebarToggle?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
}
function closeSidebar() {
    sidebarPanel?.classList.remove('open');
    sidebarOverlay?.classList.remove('active');
    sidebarToggle?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
}
sidebarToggle?.addEventListener('click', openSidebar);
$('bottomMenuBtn')?.addEventListener('click', openSidebar);
$('sidebarClose')?.addEventListener('click', closeSidebar);
sidebarOverlay?.addEventListener('click', closeSidebar);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });

$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    detachLive();
    try { await signOut(auth); } catch (_) { /* ignore */ }
    window.location.replace('login.html');
});

// Connection indicator (tiny, built-in Firebase node)
onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});

// ============================================================
// ACCOUNT RECOVERY (only when the user record is missing/incomplete)
// ============================================================
async function recordExists(uid, prof) {
    if (['uid', 'email', 'referralCode', 'username', 'createdAt', 'name'].some((f) => prof[f] !== undefined)) return true;
    if (Object.keys(prof).length > 0) return true;
    // Rare: none of the small fields exist - confirm with one full read
    const snap = await get(ref(db, `users/${uid}`));
    return snap.exists();
}

async function fillMissingMetadata(uid, prof, authUser) {
    const updates = {};
    if (!prof.uid) updates.uid = uid;
    if (!prof.email && authUser.email) updates.email = authUser.email;
    if (!prof.username) updates.username = uid;
    if (!prof.referralCode) updates.referralCode = uid;
    if (!prof.name) updates.name = authUser.displayName || 'User';
    if (!prof.createdAt) updates.createdAt = serverNow();
    if (!prof.teamStructure) updates.teamStructure = { level1: 0, level2: 0, level3: 0, level4: 0, level5: 0 };
    if (Object.keys(updates).length) {
        try {
            await update(ref(db, `users/${uid}`), updates);
            Object.assign(prof, updates);
        } catch (err) {
            console.warn('Metadata fill skipped:', err);
        }
    }
}

async function emailUsedByOtherAccount(email, uid) {
    if (!email) return false;
    try {
        const snap = await get(query(ref(db, 'users'), orderByChild('email'), equalTo(email), limitToFirst(2)));
        if (!snap.exists()) return false;
        return Object.keys(snap.val()).some((k) => k !== uid);
    } catch (_) {
        return false;
    }
}

// Creates a fresh record ONLY if none exists (transaction = can never overwrite)
async function createMissingRecord(uid, authUser) {
    const now = serverNow();
    const fresh = {
        uid, email: authUser.email || '', username: uid, referralCode: uid,
        name: authUser.displayName || 'User', createdAt: now, lastLogin: now,
        depositWallet: 0, referralWallet: 0, swapWallet: 0, rndWallet: 0, lockedRND: 0,
        releaseWallet: 0, totalReleased: 0, activePackages: 0, totalStake: 0, totalReferrals: 0,
        teamBusiness: 0, rank: 'Member', role: 'user', banned: false, referredBy: '',
        teamStructure: { level1: 0, level2: 0, level3: 0, level4: 0, level5: 0 }
    };
    const res = await runTransaction(ref(db, `users/${uid}`), (cur) => {
        if (cur !== null) return; // exists → abort, never overwrite
        return fresh;
    });
    if (res.committed) {
        try {
            await update(ref(db), { [`usernames/${uid}`]: uid, [`referralCodes/${uid}`]: uid });
        } catch (_) { /* index only */ }
    }
    return res.committed;
}

// ============================================================
// DAILY RELEASE (server date, per-package dates, duplicate-proof)
// ============================================================
function packageStartKey(pkg) {
    const ts = num(pkg && (pkg.purchaseDate || pkg.timestamp));
    return ts > 0 ? dateKey(ts) : '';
}

// The last day already released for this package.
// = the latest of: the package's own lastReleaseDate, the user's
//   lastReleaseDate (old packages) and the purchase day.
//   Taking the latest can never release a day twice.
function packageBaseKey(pkg, userLastKey, today) {
    const candidates = [pkg.lastReleaseDate, userLastKey, packageStartKey(pkg)].filter(isDateKey);
    if (!candidates.length) return addDays(today, -1); // same as old behaviour (1 day) when no date exists at all
    return candidates.reduce((a, b) => (a > b ? a : b));
}

// Pure calculation, used for the pre-check AND inside the transaction.
function computeRelease(pkgs, userLastKey, today) {
    const changes = {};
    let total = 0;
    let anyChange = false;

    for (const [key, pkg] of Object.entries(pkgs || {})) {
        if (!pkg || typeof pkg !== 'object' || pkg.status !== 'active') continue;

        const remaining = round8(pkg.remainingRND);
        const daily = round8(pkg.dailyRelease);

        if (remaining <= 0) {
            changes[key] = { complete: true, amount: 0, today: 0, pending: 0, days: 0 };
            anyChange = true;
            continue;
        }
        if (daily <= 0) continue;

        const base = packageBaseKey(pkg, userLastKey, today);
        const days = daysBetween(base, today);
        if (days <= 0) continue;

        const amount = round8(Math.min(daily * days, remaining));
        const todayAmt = round8(Math.min(daily, amount));
        const pendingAmt = round8(amount - todayAmt);
        const left = round8(remaining - amount);

        changes[key] = { complete: left <= 0.00000001, amount, today: todayAmt, pending: pendingAmt, days, left };
        total = round8(total + amount);
        anyChange = true;
    }
    return { changes, total, anyChange };
}

async function processDailyRelease(uid) {
    if (releaseInProgress) return false;
    releaseInProgress = true;
    const today = todayKey();
    let releasedNow = 0;

    try {
        // Cheap pre-check with data we already have
        const pre = computeRelease(packages, profile.lastReleaseDate, today);
        if (!pre.anyChange) return false;

        const result = await runTransaction(ref(db, `users/${uid}`), (cur) => {
            if (!cur) return cur; // empty cache → SDK retries with server data

            const plan = computeRelease(cur.packages || {}, cur.lastReleaseDate, today);
            releasedNow = 0;
            if (!plan.anyChange) return; // already done (other tab/device) → abort
            releasedNow = plan.total;

            const now = serverNow();
            const pkgs = cur.packages || {};
            const txs = cur.transactions || {};

            for (const [key, ch] of Object.entries(plan.changes)) {
                const pkg = pkgs[key];
                if (!pkg) continue;

                if (ch.amount > 0) {
                    pkg.remainingRND = round8(num(pkg.remainingRND) - ch.amount);
                    pkg.releasedRND = round8(num(pkg.releasedRND) + ch.amount);
                    pkg.lastReleaseDate = today;

                    const relId = `rel_${key}_${today}`;
                    if (!txs[relId]) {
                        txs[relId] = {
                            type: 'daily_release', amount: ch.today, currency: 'RND',
                            packageId: key, planName: pkg.planName || 'Package',
                            timestamp: now, date: today, status: 'completed', txId: relId,
                            description: `Daily release of ${ch.today.toFixed(4)} RND`
                        };
                    }
                    if (ch.pending > 0) {
                        const penId = `relp_${key}_${today}`;
                        if (!txs[penId]) {
                            txs[penId] = {
                                type: 'pending_release', amount: ch.pending, currency: 'RND',
                                packageId: key, planName: pkg.planName || 'Package',
                                timestamp: now, date: today, status: 'completed', txId: penId,
                                daysCount: ch.days - 1,
                                description: `Pending release of ${ch.pending.toFixed(4)} RND for ${ch.days - 1} day(s)`
                            };
                        }
                    }
                }
                if (ch.complete || num(pkg.remainingRND) <= 0) {
                    pkg.remainingRND = 0;
                    pkg.status = 'completed';
                    pkg.completedDate = pkg.completedDate || today;
                }
            }

            if (plan.total > 0) {
                cur.rndWallet = round8(num(cur.rndWallet) + plan.total);
                cur.lockedRND = Math.max(0, round8(num(cur.lockedRND) - plan.total));
                cur.totalReleased = round8(num(cur.totalReleased) + plan.total);
            }
            cur.lastReleaseDate = today;
            cur.packages = pkgs;
            cur.transactions = txs;
            return cur;
        });

        if (result.committed && result.snapshot.exists()) {
            const data = result.snapshot.val();
            packages = data.packages || {};
            for (const f of PROFILE_FIELDS) if (data[f] !== undefined) profile[f] = data[f];
            if (releasedNow > 0) showToast(`Daily release credited: +${fmtRnd(releasedNow)} RND`, 'success');
            return true;
        }
        return false;
    } catch (err) {
        console.error('Daily release error (will retry next visit):', err);
        return false;
    } finally {
        releaseInProgress = false;
    }
}

// ============================================================
// REFERRAL COMMISSION RETRY (for packages whose commission did not finish)
// ============================================================

// Resolves a referral identifier to a uid with small reads.
// Returns uid or null (= genuinely not found). Throws on network errors.
async function resolveUid(identifier) {
    const id = String(identifier || '').trim();
    if (!id) return null;
    const candidates = [id];
    if (id.toUpperCase() !== id) candidates.push(id.toUpperCase());

    const exists = async (uid) => {
        if (!isValidFirebaseKey(uid)) return false;
        const [a, b, c] = await Promise.all([
            readSmall(`users/${uid}/referralCode`), readSmall(`users/${uid}/uid`), readSmall(`users/${uid}/email`)
        ]);
        return a !== null || b !== null || c !== null;
    };

    // 1. uid (current codes are uids)
    if (await exists(id)) return id;

    // 2. index nodes
    for (const c of candidates) {
        if (!isValidFirebaseKey(c)) continue;
        const [byCode, byName] = await Promise.all([readSmall(`referralCodes/${c}`), readSmall(`usernames/${c}`)]);
        for (const m of [byCode, byName]) if (typeof m === 'string' && await exists(m)) return m;
    }

    // 3. indexed queries (rules have .indexOn referralCode / username)
    const usersRef = ref(db, 'users');
    for (const c of candidates) {
        const s = await get(query(usersRef, orderByChild('referralCode'), equalTo(c), limitToFirst(1)));
        if (s.exists()) return Object.keys(s.val())[0];
    }
    const s2 = await get(query(usersRef, orderByChild('username'), equalTo(id), limitToFirst(1)));
    if (s2.exists()) return Object.keys(s2.val())[0];

    // 4. old short codes = first characters of the sponsor's uid
    if (id.length >= 6 && id.length < 20 && isValidFirebaseKey(id)) {
        const s3 = await get(query(usersRef, orderByKey(), startAt(id), endAt(id + ''), limitToFirst(2)));
        if (s3.exists()) {
            const keys = Object.keys(s3.val()).filter((k) => k.startsWith(id));
            if (keys.length === 1) return keys[0];
            if (keys.length > 1) console.warn('Ambiguous short referral code:', id, keys);
        }
    }

    // 5. last resort: full record exists under this key
    if (isValidFirebaseKey(id)) {
        const full = await get(ref(db, `users/${id}`));
        if (full.exists()) return id;
    }
    return null;
}

// Was this level already paid? (new txId check + old history check)
async function commissionAlreadyPaid(sponsorUid, commTxId, buyerUid, packageId, level) {
    const tx = await readSmall(`users/${sponsorUid}/transactions/${commTxId}`);
    if (tx !== null) return true;
    const snap = await get(query(ref(db, `users/${sponsorUid}/commissionHistory`), orderByChild('packageId'), equalTo(packageId)));
    if (!snap.exists()) return false;
    let found = false;
    snap.forEach((c) => {
        const h = c.val() || {};
        if (h.txId === commTxId ||
            (h.type === 'referral_commission' && h.fromUid === buyerUid && h.packageId === packageId && Number(h.level) === level)) {
            found = true;
            return true;
        }
        return false;
    });
    return found;
}

async function processReferralCommission(buyerUid, packageId) {
    const pkgRef = ref(db, `users/${buyerUid}/packages/${packageId}`);
    const claimToken = 'clm_' + randomId();
    let claimed = false;

    try {
        // STEP 1: claim lock on the package (prevents two tabs processing together)
        const claim = await runTransaction(pkgRef, (pkg) => {
            if (!pkg) return pkg;
            if (pkg.commissionProcessed === true) return;
            if (pkg.status !== 'active' && pkg.status !== 'completed') return;
            if (pkg.commissionProcessing === true && (serverNow() - num(pkg.commissionProcessingAt)) < COMMISSION_STALE_MS) return;
            pkg.commissionProcessing = true;
            pkg.commissionProcessingAt = serverNow();
            pkg.commissionClaimToken = claimToken;
            return pkg;
        });
        if (!claim.committed) return null;
        const claimedPkg = claim.snapshot.val();
        if (!claimedPkg || claimedPkg.commissionClaimToken !== claimToken) return null;
        claimed = true;

        const packageAmount = round2(claimedPkg.usdtAmount);
        const rate = num(claimedPkg.rndPriceAtTime) || rndPrice;
        if (packageAmount <= 0) {
            await finalizeCommission(pkgRef, claimToken, [], 'Package amount is zero');
            return true;
        }

        // STEP 2: buyer info (small reads)
        const [buyerRef, buyerName, buyerCode] = await Promise.all([
            readSmall(`users/${buyerUid}/referredBy`),
            readSmall(`users/${buyerUid}/username`),
            readSmall(`users/${buyerUid}/referralCode`)
        ]);
        const fromUserName = buyerName || buyerCode || buyerUid;

        // STEP 3: walk the upline
        let currentRef = typeof buyerRef === 'string' ? buyerRef : '';
        let level = 1;
        const visited = new Set([buyerUid]);
        const paidIds = [];
        let note = '';

        while (currentRef && level <= COMMISSION_LEVELS.length) {
            const sponsorUid = await resolveUid(currentRef); // throws on network error → retry later
            if (!sponsorUid) {
                note = `Referrer not found at level ${level}: ${currentRef}`;
                console.warn('⚠️', note);
                break;
            }
            if (visited.has(sponsorUid)) {
                note = `Loop detected at level ${level}`;
                console.warn('⚠️', note);
                break;
            }
            visited.add(sponsorUid);

            const lvl = level;
            const percent = COMMISSION_LEVELS[lvl - 1].percent;
            const amount = round2(packageAmount * percent);
            const commTxId = `comm_${packageId}_L${lvl}`;

            if (amount > 0) {
                const paid = await commissionAlreadyPaid(sponsorUid, commTxId, buyerUid, packageId, lvl);
                if (!paid) {
                    const now = serverNow();
                    const base = `users/${sponsorUid}`;
                    const histKey = `c${now}_${packageId}_L${lvl}`;
                    const record = {
                        type: 'referral_commission', amount, currency: 'USDT', level: lvl, percent: percent * 100,
                        fromUser: fromUserName, fromUid: buyerUid, packageId, rate,
                        timestamp: now, date: todayKey(), status: 'completed', txId: commTxId
                    };
                    // ONE atomic write: either everything is saved or nothing is.
                    await update(ref(db), {
                        [`${base}/transactions/${commTxId}`]: record,
                        [`${base}/commissionHistory/${histKey}`]: { ...record, description: `${percent * 100}% from Level ${lvl}` },
                        [`${base}/referralWallet`]: increment(amount),
                        [`${base}/referralEarnings`]: increment(amount),
                        [`${base}/totalReferralCommission`]: increment(amount),
                        [`${base}/level${lvl}Earnings`]: increment(amount),
                        [`${base}/teamBusiness`]: increment(packageAmount)
                    });
                    // Verify it really reached the server
                    const check = await readSmall(`${base}/transactions/${commTxId}`);
                    if (check === null) throw new Error(`Commission write not confirmed (level ${lvl})`);
                }
                paidIds.push(commTxId);
            }

            const nextRef = await readSmall(`users/${sponsorUid}/referredBy`);
            currentRef = typeof nextRef === 'string' ? nextRef : '';
            level++;
        }

        // STEP 4: mark processed only after every level is done or classified
        await finalizeCommission(pkgRef, claimToken, paidIds, note);
        console.log('✅ Commission processed for', packageId, '| levels:', paidIds.length);
        return true;
    } catch (err) {
        console.error('❌ Commission error (will retry on next visit):', err);
        if (claimed) {
            try {
                await runTransaction(pkgRef, (pkg) => {
                    if (!pkg) return pkg;
                    if (pkg.commissionClaimToken !== claimToken) return;
                    pkg.commissionProcessing = false;
                    pkg.commissionClaimToken = null;
                    pkg.commissionLastError = String(err && err.message || err).slice(0, 200);
                    pkg.commissionLastErrorAt = serverNow();
                    return pkg;
                });
            } catch (_) { /* stale lock expires after 2 minutes anyway */ }
        }
        return null;
    }
}

async function finalizeCommission(pkgRef, claimToken, paidIds, note) {
    const res = await runTransaction(pkgRef, (pkg) => {
        if (!pkg) return pkg;
        if (pkg.commissionClaimToken && pkg.commissionClaimToken !== claimToken) return;
        pkg.commissionProcessed = true;
        pkg.commissionProcessedAt = serverNow();
        pkg.commissionProcessing = false;
        pkg.commissionTxIds = paidIds;
        pkg.commissionClaimToken = null;
        pkg.commissionPartial = false;
        pkg.commissionStatus = note ? 'chain_ended' : 'completed';
        if (note) pkg.commissionNote = note;
        return pkg;
    });
    if (!res.committed) console.warn('⚠️ Commission finalize not committed');
}

async function runPendingCommissions(uid) {
    if (commissionInProgress) return;
    commissionInProgress = true;
    try {
        const now = serverNow();
        const pending = Object.entries(packages || {})
            .filter(([, p]) => p && (p.status === 'active' || p.status === 'completed') &&
                p.commissionProcessed !== true &&
                !(p.commissionProcessing === true && (now - num(p.commissionProcessingAt)) < COMMISSION_STALE_MS))
            .map(([k]) => k);
        for (const key of pending) {
            await processReferralCommission(uid, key);
        }
    } catch (err) {
        console.warn('Commission queue error:', err);
    } finally {
        commissionInProgress = false;
    }
}

// ============================================================
// STATS
// ============================================================
// Package amount: new packages store totalAmount, old ones usdtAmount (same as invoice.js)
const pkgAmount = (pkg) => num(pkg.totalAmount ?? pkg.usdtAmount);

function calculateStats() {
    let locked = 0, daily = 0, active = 0, stake = 0, released = 0, invested = 0, counted = 0;
    for (const pkg of Object.values(packages || {})) {
        if (!pkg || typeof pkg !== 'object') continue;
        const st = String(pkg.status || '').toLowerCase();
        if (pkg.status === 'active') {
            locked += num(pkg.remainingRND);
            daily += num(pkg.dailyRelease);
            active++;
            stake += pkgAmount(pkg);
        }
        // Total invested = active + completed packages (refunded / cancelled / failed not counted)
        if ((st === 'active' || st === 'completed') && pkg.refunded !== true) {
            invested += pkgAmount(pkg);
            counted++;
        }
        released += num(pkg.releasedRND);
    }
    return {
        totalLockedRND: round8(locked), totalDailyRelease: round8(daily), activePackages: active,
        activeStake: round2(stake), totalInvested: round2(invested), countedPackages: counted,
        totalReleasedFromPackages: round8(released),
        totalPackages: Object.keys(packages || {}).length
    };
}

// ============================================================
// RECENT TRANSACTIONS
// ============================================================
const TX_META = {
    deposit:             { label: 'Deposit',              icon: 'bi-arrow-down-circle', c: 'var(--rnd-green)',  soft: 'var(--rnd-green-soft)',  dir: 'credit' },
    package:             { label: 'Package Purchase',     icon: 'bi-box-seam',          c: 'var(--rnd-violet)', soft: 'var(--rnd-violet-soft)', dir: 'debit' },
    daily_release:       { label: 'Daily Release',        icon: 'bi-clock-history',     c: 'var(--rnd-blue)',   soft: 'var(--rnd-blue-soft)',   dir: 'credit' },
    pending_release:     { label: 'Pending Release',      icon: 'bi-hourglass-split',   c: 'var(--rnd-blue)',   soft: 'var(--rnd-blue-soft)',   dir: 'credit' },
    referral_commission: { label: 'Referral Commission',  icon: 'bi-people',            c: 'var(--rnd-gold)',   soft: 'var(--rnd-gold-soft)',   dir: 'credit' },
    withdrawal:          { label: 'Withdrawal',           icon: 'bi-arrow-up-circle',   c: 'var(--rnd-red)',    soft: 'var(--rnd-red-soft)',    dir: 'debit' },
    swap:                { label: 'Swap',                 icon: 'bi-arrow-repeat',      c: 'var(--rnd-cyan)',   soft: 'var(--rnd-cyan-soft)',   dir: 'neutral' },
    transfer_sent:       { label: 'Money Sent',           icon: 'bi-send',              c: 'var(--rnd-red)',    soft: 'var(--rnd-red-soft)',    dir: 'debit' },
    transfer_received:   { label: 'Money Received',       icon: 'bi-send-check',        c: 'var(--rnd-green)',  soft: 'var(--rnd-green-soft)',  dir: 'credit' },
    rank_reward:         { label: 'Rank Reward',          icon: 'bi-trophy',            c: 'var(--rnd-gold)',   soft: 'var(--rnd-gold-soft)',   dir: 'credit' }
};

function txMeta(type) {
    const t = String(type || '').toLowerCase();
    if (TX_META[t]) return TX_META[t];
    if (t.includes('withdraw')) return TX_META.withdrawal;
    if (t.includes('deposit')) return TX_META.deposit;
    if (t.includes('swap')) return TX_META.swap;
    if (t.includes('reward') || t.includes('bonus') || t.includes('offer')) return TX_META.rank_reward;
    if (t.includes('commission')) return TX_META.referral_commission;
    return { label: String(type || 'Transaction').replace(/_/g, ' '), icon: 'bi-receipt', c: 'var(--rnd-muted)', soft: 'rgba(148,163,184,.1)', dir: 'neutral' };
}

async function loadRecentTransactions(uid) {
    const box = $('recentTxList');
    if (!box) return;
    try {
        const snap = await get(query(ref(db, `users/${uid}/transactions`), orderByChild('timestamp'), limitToLast(RECENT_TX_LIMIT)));
        const items = [];
        snap.forEach((c) => { const v = c.val(); if (v && typeof v === 'object') items.push({ id: c.key, ...v }); });
        items.sort((a, b) => num(b.timestamp) - num(a.timestamp));

        if (!items.length) {
            box.innerHTML = '<div class="empty"><i class="bi bi-inbox"></i>No transactions yet</div>';
            return;
        }
        box.innerHTML = items.map((tx) => {
            const m = txMeta(tx.type);
            const cur = String(tx.currency || (String(tx.type).includes('release') ? 'RND' : 'USDT')).toUpperCase();
            const amt = num(tx.amount);
            const amtText = (cur === 'RND' ? fmtRnd(amt) : fmt(amt, 2)) + ' ' + escapeHtml(cur);
            const sign = m.dir === 'credit' ? '+' : m.dir === 'debit' ? '−' : '';
            const title = tx.type === 'referral_commission' && tx.level ? `${m.label} • L${escapeHtml(tx.level)}` : m.label;
            return `
              <div class="tx-item">
                <div class="tx-icon" style="--c:${m.c};--soft:${m.soft}"><i class="bi ${m.icon}"></i></div>
                <div class="tx-main">
                  <div class="tx-title">${escapeHtml(title)}</div>
                  <div class="tx-date">${escapeHtml(formatDateTime(tx.timestamp) || tx.date || '')}</div>
                </div>
                <div class="tx-amount ${m.dir}">${sign}${amtText}<span class="tx-status">${escapeHtml(tx.status || '')}</span></div>
              </div>`;
        }).join('');
    } catch (err) {
        console.warn('Recent transactions failed:', err);
        box.innerHTML = '<div class="empty"><i class="bi bi-wifi-off"></i>Could not load transactions</div>';
    }
}

// ============================================================
// DAYS (India date, server time)
// ============================================================
function daysSince(ts) {
    const n = num(ts);
    if (!n) return null;
    return Math.max(0, daysBetween(dateKey(n), todayKey()));
}

function dayInfo() {
    let releaseDay = 0;          // old dashboard: Day N = released RND / daily release
    let firstPkgTs = 0;
    for (const pkg of Object.values(packages || {})) {
        if (!pkg || typeof pkg !== 'object') continue;
        const st = String(pkg.status || '').toLowerCase();
        if (st !== 'active' && st !== 'completed') continue;
        const t = num(pkg.purchaseDate || pkg.timestamp);
        if (t && (!firstPkgTs || t < firstPkgTs)) firstPkgTs = t;
        if (st === 'active' && num(pkg.dailyRelease) > 0) {
            releaseDay = Math.max(releaseDay, Math.floor(num(pkg.releasedRND) / num(pkg.dailyRelease) + 1e-6));
        }
    }
    return { releaseDay, joinedDays: daysSince(profile.createdAt), packageDays: firstPkgTs ? daysSince(firstPkgTs) : null };
}
const dayWord = (n) => `${n} day${n === 1 ? '' : 's'}`;

// ============================================================
// RENDER
// ============================================================
function renderSidebar(uid) {
    const name = profile.name || 'User';
    if ($('sidebarName')) $('sidebarName').textContent = name;
    if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + uid;
    if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(name).trim().charAt(0) || 'U').toUpperCase();
    const ts = profile.teamStructure || {};
    if ($('referralBadge')) $('referralBadge').textContent = String(num(ts.level1));
}

function renderTopbar() {
    if ($('rateChipValue')) $('rateChipValue').textContent = `1 RND = $${fmt(rndPrice, 4)}`;
    if ($('topbarDate')) {
        $('topbarDate').textContent = new Intl.DateTimeFormat('en-IN', {
            weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: RELEASE_TIMEZONE
        }).format(new Date(serverNow()));
    }
}

function renderDashboard(uid) {
    const p = profile;
    const stats = calculateStats();
    const name = p.name || 'User';
    const rank = calculateRank(p.teamBusiness);
    const isMember = rank === 'Member';
    const ts = p.teamStructure || {};
    const lv = [1, 2, 3, 4, 5].map((i) => num(ts['level' + i]));
    const teamTotal = lv.reduce((a, b) => a + b, 0);
    const referralCode = p.referralCode || uid;
    const referralLink = `${REGISTER_URL}?ref=${encodeURIComponent(referralCode)}`;
    const lockedRnd = stats.totalLockedRND || num(p.lockedRND);
    const totalReleased = Math.max(num(p.totalReleased), stats.totalReleasedFromPackages);
    // Same as Invoice "Total Invested"; stored field only if no package could be read
    const totalStake = stats.countedPackages > 0 ? stats.totalInvested : num(p.totalStake);
    const levelColors = ['var(--rnd-green)', 'var(--rnd-mint)', 'var(--rnd-blue)', 'var(--rnd-violet)', 'var(--rnd-pink)'];
    const levelPct = ['8%', '4%', '2%', '1%', '1%'];
    const shareText = encodeURIComponent('Join me on RND Staking: ' + referralLink);
    const di = dayInfo();

    renderSidebar(uid);
    renderTopbar();

    $('dashboardContent').innerHTML = `
      <!-- WELCOME -->
      <section class="welcome">
        <div style="min-width:0">
          <div class="welcome-greet">${escapeHtml(getGreeting())}</div>
          <h2>${escapeHtml(name)} <span>👋</span></h2>
          <div class="chip-row">
            <span class="chip id" title="${escapeHtml(uid)}"><i class="bi bi-person-badge"></i><span class="id-text">${escapeHtml(uid)}</span>
              <button type="button" data-copy="${escapeHtml(uid)}" data-copy-label="User ID">Copy</button></span>
            <span class="chip rank ${isMember ? 'member' : ''}"><i class="bi bi-award"></i>${escapeHtml(rank)}</span>
            <span class="chip"><i class="bi bi-box-seam"></i>${stats.totalPackages} Package${stats.totalPackages === 1 ? '' : 's'}</span>
            ${di.releaseDay > 0 ? `<span class="chip"><i class="bi bi-calendar-check"></i>Day ${di.releaseDay}</span>` : ''}
            ${di.joinedDays !== null ? `<span class="chip" title="Account created ${escapeHtml(formatDateTime(p.createdAt))}"><i class="bi bi-person-check"></i>Joined ${di.joinedDays === 0 ? 'today' : dayWord(di.joinedDays) + ' ago'}</span>` : ''}
            ${di.packageDays !== null ? `<span class="chip"><i class="bi bi-hourglass-split"></i>Package active ${di.packageDays === 0 ? 'since today' : dayWord(di.packageDays)}</span>` : ''}
          </div>
        </div>
        <div class="welcome-actions">
          <a href="deposit.html" class="btn-primary-custom"><i class="bi bi-plus-circle"></i>Deposit</a>
          <a href="buy-package.html" class="btn-outline-custom"><i class="bi bi-box-seam"></i>Buy Package</a>
        </div>
      </section>

      <!-- WALLETS -->
      <section class="wallet-grid" aria-label="Wallet balances">
        <div class="wallet-card deposit">
          <div class="wallet-top"><div class="wallet-icon"><i class="bi bi-wallet2"></i></div><span class="wallet-cur">USDT</span></div>
          <div class="wallet-label">Deposit Wallet</div>
          <div class="wallet-number" id="depositWalletValue">${fmtUsd(p.depositWallet)}</div>
          <div class="wallet-sub">Used for package purchases</div>
          <div class="wallet-actions"><a href="deposit.html">Deposit</a><a href="buy-package.html">Buy</a></div>
        </div>
        <div class="wallet-card referral">
          <div class="wallet-top"><div class="wallet-icon"><i class="bi bi-people"></i></div><span class="wallet-cur">USDT</span></div>
          <div class="wallet-label">Referral Wallet</div>
          <div class="wallet-number" id="referralWalletValue">${fmtUsd(p.referralWallet)}</div>
          <div class="wallet-sub">Referral commission earnings</div>
          <div class="wallet-actions"><a href="withdrawal.html">Withdraw</a><a href="transfer.html">Send</a></div>
        </div>
        <div class="wallet-card swap">
          <div class="wallet-top"><div class="wallet-icon"><i class="bi bi-arrow-repeat"></i></div><span class="wallet-cur">USDT</span></div>
          <div class="wallet-label">Swap Wallet</div>
          <div class="wallet-number" id="swapWalletValue">${fmtUsd(p.swapWallet)}</div>
          <div class="wallet-sub">USDT received from RND swaps</div>
          <div class="wallet-actions"><a href="swap.html">Swap</a><a href="buy-package.html">Buy</a></div>
        </div>
        <div class="wallet-card rnd">
          <div class="wallet-top"><div class="wallet-icon"><i class="bi bi-coin"></i></div><span class="wallet-cur">RND</span></div>
          <div class="wallet-label">RND Wallet</div>
          <div class="wallet-number" id="rndWalletValue">${fmtRnd(p.rndWallet)}</div>
          <div class="wallet-sub">≈ ${fmtUsd(num(p.rndWallet) * rndPrice)} • Available RND</div>
          <div class="wallet-actions"><a href="swap.html">Swap</a><a href="withdrawal.html">Withdraw</a></div>
        </div>
      </section>

      <div class="release-banner">
        <span class="rb-note"><i class="bi bi-info-circle"></i>Fixed daily release, credited every day (India time) until each package completes.</span>
        <span>Daily Release: <strong id="releaseWalletInfo">${fmtRnd(stats.totalDailyRelease)} RND</strong></span>
        <span>Locked: <strong id="lockedRNDInfo">${fmtRnd(lockedRnd)} RND</strong></span>
      </div>

      <!-- QUICK ACTIONS -->
      <section class="section">
        <div class="section-head"><h2><i class="bi bi-lightning-charge"></i>Quick Actions</h2></div>
        <div class="qa-grid">
          <a class="qa" href="deposit.html" style="--c:var(--rnd-green);--soft:var(--rnd-green-soft)"><i class="bi bi-arrow-down-circle"></i>Deposit</a>
          <a class="qa" href="buy-package.html" style="--c:var(--rnd-violet);--soft:var(--rnd-violet-soft)"><i class="bi bi-box-seam"></i>Buy Package</a>
          <a class="qa" href="swap.html" style="--c:var(--rnd-cyan);--soft:var(--rnd-cyan-soft)"><i class="bi bi-arrow-repeat"></i>Swap</a>
          <a class="qa" href="withdrawal.html" style="--c:var(--rnd-red);--soft:var(--rnd-red-soft)"><i class="bi bi-arrow-up-circle"></i>Withdrawal</a>
          <a class="qa" href="transfer.html" style="--c:var(--rnd-blue);--soft:var(--rnd-blue-soft)"><i class="bi bi-send"></i>Transfer</a>
          <a class="qa" href="referrals.html" style="--c:var(--rnd-gold);--soft:var(--rnd-gold-soft)"><i class="bi bi-people"></i>Referrals</a>
        </div>
      </section>

      <!-- STATISTICS -->
      <section class="section">
        <div class="section-head"><h2><i class="bi bi-bar-chart"></i>Overview</h2></div>
        <div class="stat-grid">
          <div class="stat-card" style="--c:var(--rnd-green)"><div class="s-label"><i class="bi bi-safe"></i>Total Stake</div><div class="s-value" id="totalStakeValue">${fmtUsd(totalStake)}</div><div class="s-hint">USDT invested in packages</div></div>
          <div class="stat-card" style="--c:var(--rnd-violet)"><div class="s-label"><i class="bi bi-box-seam"></i>Active Packages</div><div class="s-value" id="activePackagesValue">${stats.activePackages}</div><div class="s-hint">${stats.totalPackages} total</div></div>
          <div class="stat-card" style="--c:var(--rnd-blue)"><div class="s-label"><i class="bi bi-cash-stack"></i>Total Released RND</div><div class="s-value" id="totalReleasedValue">${fmtRnd(totalReleased)}</div><div class="s-hint">Released so far</div></div>
          <div class="stat-card" style="--c:var(--rnd-violet)"><div class="s-label"><i class="bi bi-lock"></i>Locked RND</div><div class="s-value" id="lockedRNDValue">${fmtRnd(lockedRnd)}</div><div class="s-hint">Still to be released</div></div>
          <div class="stat-card" style="--c:var(--rnd-gold)"><div class="s-label"><i class="bi bi-graph-up-arrow"></i>Team Business</div><div class="s-value" id="teamBusinessValue">${fmtUsd(p.teamBusiness)}</div><div class="s-hint">5-level network volume</div></div>
          <div class="stat-card" style="--c:var(--rnd-gold)"><div class="s-label"><i class="bi bi-award"></i>Current Rank</div><div class="s-value">${escapeHtml(rank)}</div><div class="s-hint"><a href="rank-reward.html" class="text-success">View rank rewards →</a></div></div>
          <div class="stat-card" style="--c:var(--rnd-mint)"><div class="s-label"><i class="bi bi-people"></i>Referral Count</div><div class="s-value" id="totalReferralsValue">${teamTotal}</div><div class="s-hint">${lv[0]} direct</div></div>
          <div class="stat-card" style="--c:var(--rnd-gold)"><div class="s-label"><i class="bi bi-coin"></i>Referral Earnings</div><div class="s-value">${fmtUsd(p.referralEarnings)}</div><div class="s-hint">All levels combined</div></div>
        </div>
      </section>

      <!-- REFERRAL (Recent Transactions removed — full list is on transactions.html) -->
      <section class="section two-col">
          <div class="card-glass">
            <div class="section-head"><h2><i class="bi bi-cash-stack"></i>Referral Commissions</h2><a href="referrals.html">Details</a></div>
            ${[1, 2, 3, 4, 5].map((i) => `
              <div class="comm-row"><span class="lvl"><span class="dot" style="--c:${levelColors[i - 1]}"></span>Level ${i} (${levelPct[i - 1]})</span><span class="amt">${fmtUsd(p['level' + i + 'Earnings'])}</span></div>`).join('')}
            <div class="comm-total"><span>Total Earnings</span><span class="mono">${fmtUsd(p.referralEarnings)}</span></div>
          </div>

          <div class="card-glass">
            <div class="section-head"><h2><i class="bi bi-link-45deg"></i>Your Referral Link</h2></div>
            <p class="text-muted" style="font-size:.85rem">Share this link. People who register with it join your team.</p>
            <div class="referral-box">
              <code title="${escapeHtml(referralLink)}">${escapeHtml(referralLink)}</code>
              <button class="copy-btn" type="button" data-copy="${escapeHtml(referralLink)}" data-copy-label="Referral link"><i class="bi bi-clipboard"></i> Copy</button>
            </div>
            <div class="share-row">
              <a href="https://wa.me/?text=${shareText}" target="_blank" rel="noopener"><i class="bi bi-whatsapp"></i>WhatsApp</a>
              <a href="https://t.me/share/url?url=${encodeURIComponent(referralLink)}" target="_blank" rel="noopener"><i class="bi bi-telegram"></i>Telegram</a>
              <button type="button" id="nativeShareBtn"><i class="bi bi-share"></i>Share</button>
            </div>
          </div>
      </section>

      <!-- TEAM BY LEVEL -->
      <section class="section">
        <div class="section-head"><h2><i class="bi bi-diagram-3"></i>Team Members by Level</h2><a href="referrals.html">View team</a></div>
        <div class="level-grid">
          ${lv.map((n, i) => `<div class="level-card" style="--c:${levelColors[i]}"><div class="n">${n}</div><div class="l">Level ${i + 1}</div></div>`).join('')}
        </div>
      </section>
    `;

    bindContentEvents(referralLink);
}

function copyText(text, label) {
    const done = () => showToast(`${label || 'Text'} copied!`, 'success');
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
        fallbackCopy(text, done);
    }
}
function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (_) { showToast('Copy failed. Please copy manually.', 'error'); }
    ta.remove();
}
window.copyUserId = (id) => copyText(String(id || ''), 'User ID');

function bindContentEvents(referralLink) {
    document.querySelectorAll('#dashboardContent [data-copy]').forEach((btn) => {
        btn.addEventListener('click', () => copyText(btn.dataset.copy, btn.dataset.copyLabel));
    });
    const share = $('nativeShareBtn');
    if (share) {
        share.addEventListener('click', async () => {
            if (navigator.share) {
                try { await navigator.share({ title: 'RND Staking', text: 'Join me on RND Staking', url: referralLink }); } catch (_) { /* cancelled */ }
            } else {
                copyText(referralLink, 'Referral link');
            }
        });
    }
}

// Live wallet updates (tiny listeners only)
function setWalletText(field, value, animate = true) {
    const map = {
        depositWallet: ['depositWalletValue', fmtUsd],
        referralWallet: ['referralWalletValue', fmtUsd],
        swapWallet: ['swapWalletValue', fmtUsd],
        rndWallet: ['rndWalletValue', fmtRnd],
        lockedRND: null
    };
    const entry = map[field];
    if (!entry) return;
    const el = $(entry[0]);
    if (!el) return;
    const text = entry[1](value);
    if (el.textContent !== text) {
        el.textContent = text;
        if (animate) {
            el.classList.remove('flash');
            void el.offsetWidth;
            el.classList.add('flash');
        }
    }
}

function attachLive(uid) {
    detachLive();
    for (const field of LIVE_FIELDS) {
        let first = true;
        const off = onValue(ref(db, `users/${uid}/${field}`), (snap) => {
            const v = snap.exists() ? snap.val() : 0;
            profile[field] = v;
            setWalletText(field, v, !first);
            first = false;
        }, (err) => console.warn('Live listener error:', field, err));
        liveUnsubs.push(off);
    }
}

function detachLive() {
    liveUnsubs.forEach((off) => { try { off(); } catch (_) { /* ignore */ } });
    liveUnsubs = [];
}
window.addEventListener('pagehide', detachLive);

// ============================================================
// MESSAGES
// ============================================================
function showState(icon, color, title, text, buttonHtml) {
    const dc = $('dashboardContent');
    if (!dc) return;
    dc.innerHTML = `
      <div class="state-box">
        <i class="bi ${icon}" style="color:${color}"></i>
        <h4>${escapeHtml(title)}</h4>
        <p>${escapeHtml(text)}</p>
        ${buttonHtml || '<button class="btn-primary-custom" type="button" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i>Refresh</button>'}
      </div>`;
}

// ============================================================
// MAIN LOAD
// ============================================================
async function loadDashboard(user) {
    const uid = user.uid;
    currentUserId = uid;

    await Promise.all([initServerOffset(), fetchLiveRate()]);

    // 1. Small profile reads
    profile = await readProfile(uid);

    // 2. Missing record? (very rare) → safe recovery, never overwrite
    if (!(await recordExists(uid, profile))) {
        if (await emailUsedByOtherAccount(user.email, uid)) {
            showState('bi-exclamation-triangle', 'var(--rnd-gold)', 'Account Already Exists',
                'This email is registered with another account. Please contact support.');
            return;
        }
        await createMissingRecord(uid, user);
        profile = await readProfile(uid);
        showToast('Your account record was set up.', 'info');
    }

    // 3. Banned?
    if (profile.banned === true || profile.banned === 'true') {
        detachLive();
        showToast('Your account has been banned. Please contact support.', 'error');
        try { await signOut(auth); } catch (_) { /* ignore */ }
        setTimeout(() => window.location.replace('login.html'), 1500);
        return;
    }

    await fillMissingMetadata(uid, profile, user);

    // 4. Packages (needed for stats, release and commission retry)
    packages = (await readSmall(`users/${uid}/packages`)) || {};

    // 5. Daily release (only runs a transaction when something is due)
    await processDailyRelease(uid);

    // 6. Render + live wallet listeners
    renderDashboard(uid);
    attachLive(uid);

    // 7. Retry unfinished referral commissions in the background
    runPendingCommissions(uid).catch((err) => console.warn('Commission retry failed:', err));
}

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        detachLive();
        window.location.replace('login.html');
        return;
    }
    if (loadStarted) return; // token refresh etc. must not reload everything
    loadStarted = true;

    try {
        await loadDashboard(user);
    } catch (error) {
        console.error('Dashboard load error:', error);
        loadStarted = false;
        const offline = error && /network|offline|disconnected/i.test(String(error.message || error.code || ''));
        showState('bi-exclamation-triangle', 'var(--rnd-red)', 'Could not load dashboard',
            offline ? 'Please check your internet connection and try again.' : (error && error.message) || 'Please try again.');
    }
});

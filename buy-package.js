// ============================================================
// RND STAKING - BUY PACKAGE (v3, 2026 redesign)
// ============================================================
// PAYMENT OPTIONS (owner's rules):
//   1. 100% Deposit Wallet
//   2. 100% Referral Wallet
//   3. 50% Swap Wallet + 50% Deposit Wallet
//   4. 50% Swap Wallet + 50% Referral Wallet
//   (Swap Wallet can never pay more than 50% of a package.)
//
// SAFETY
// - ONE transaction checks every required balance, deducts every
//   wallet, creates the package and saves the purchase record together.
//   If any part fails, nothing is deducted. Balances can never go negative.
// - The package ID is created once per purchase attempt and checked
//   inside the transaction, so a double click / retry can never create
//   two packages. Same plan + same amount within 10 seconds is also blocked.
// - Each new package stores its payment breakdown:
//   totalAmount, depositWalletPaid, referralWalletPaid, swapWalletPaid, paymentMethod.
//   Old packages are not changed.
// - New packages start daily release the day AFTER purchase (India date,
//   server time), matching dashboard.js v13.
// - Referral commission uses the SAME method as dashboard.js v13
//   (claim lock, small reads, one atomic write per level, never paid twice,
//   retried by the dashboard if a network error happens).
//
// FIREBASE COST
// - No full user download on page load (small fields + packages only).
// - Live listeners only on the 3 USDT wallets.
// - The purchase transaction runs only when the user confirms a purchase.
// - Users can no longer write settings/rate (old code did when it was missing).
//
// v3.1 DIAMOND ROYALTY BUSINESS COUNTER
// - Every new package (from 6 Dec 2026, India time) adds its amount ONCE
//   to royalty/days/{YYYY-MM-DD}/business (company business per day).
//   The Rank Reward page uses these daily totals for the 5% Diamond Royalty.
// - The package gets royaltyCounted = that day, in the SAME atomic write,
//   so a package is never counted twice (also blocked by Firebase Rules).
// - If the write fails (network), it is retried the next time the buyer
//   opens this page. Nothing else in the purchase flow was changed.
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import {
    getDatabase, ref, get, update, runTransaction, onValue,
    query, orderByChild, orderByKey, equalTo, limitToFirst, startAt, endAt, increment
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

// ============================================================
// PLANS (unchanged)
// ============================================================
const PLANS = [
    { id: '6months',  name: '6 Months Plan',  days: 180, bonus: 25,  minAmount: 10,  css: 'p6' },
    { id: '12months', name: '12 Months Plan', days: 365, bonus: 60,  minAmount: 100, css: 'p12' },
    { id: '18months', name: '18 Months Plan', days: 540, bonus: 100, minAmount: 200, css: 'p18' }
];

// ============================================================
// PAYMENT METHODS
// ============================================================
const PAYMENT_METHODS = {
    deposit:       { label: '100% Deposit Wallet',        sub: 'Full amount from Deposit Wallet',               parts: [['depositWallet', 1]] },
    referral:      { label: '100% Referral Wallet',       sub: 'Full amount from Referral Wallet',              parts: [['referralWallet', 1]] },
    swap_deposit:  { label: '50% Swap + 50% Deposit',     sub: 'Half from Swap Wallet, half from Deposit Wallet', parts: [['swapWallet', 0.5], ['depositWallet', 0.5]] },
    swap_referral: { label: '50% Swap + 50% Referral',    sub: 'Half from Swap Wallet, half from Referral Wallet', parts: [['swapWallet', 0.5], ['referralWallet', 0.5]] }
};
const WALLET_INFO = {
    depositWallet:  { name: 'Deposit Wallet',  c: 'var(--rnd-green)' },
    referralWallet: { name: 'Referral Wallet', c: 'var(--rnd-gold)' },
    swapWallet:     { name: 'Swap Wallet',     c: 'var(--rnd-cyan)' }
};
const PAY_WALLETS = ['depositWallet', 'referralWallet', 'swapWallet'];
const DUPLICATE_WINDOW_MS = 10000;
const TIMEZONE = 'Asia/Kolkata';
const HISTORY_PAGE = 10;

// Commission settings (same as dashboard.js)
const COMMISSION_LEVELS = [
    { level: 1, percent: 0.08 },
    { level: 2, percent: 0.04 },
    { level: 3, percent: 0.02 },
    { level: 4, percent: 0.01 },
    { level: 5, percent: 0.01 }
];
const COMMISSION_STALE_MS = 2 * 60 * 1000;

// ============================================================
// STATE
// ============================================================
let currentUserId = null;
let serverOffset = 0;
let rndPrice = 0;
let wallets = { depositWallet: 0, referralWallet: 0, swapWallet: 0 };
let packages = {};
let selectedPlan = null;
let selectedMethod = 'deposit';
let isPurchasing = false;
let attempt = null;          // { key, packageId, txId } - reused for retries of the same purchase
let liveUnsubs = [];
let historyShown = HISTORY_PAGE;
let started = false;

// ============================================================
// HELPERS
// ============================================================
const $ = (id) => document.getElementById(id);
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function round(value, dp) { const f = Math.pow(10, dp); return Math.round((num(value) + Number.EPSILON) * f) / f; }
const round2 = (v) => round(v, 2);
const round8 = (v) => round(v, 8);
const fmt = (v, dp) => num(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const fmtUsd = (v) => '$' + fmt(v, 2);
const fmtRnd = (v, dp = 4) => fmt(v, dp) + ' RND';

function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function isValidFirebaseKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 128 && !/[.#$\[\]\/]/.test(key);
}
function randomId() {
    return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}
function serverNow() { return Date.now() + serverOffset; }
// ============================================================
// DIAMOND ROYALTY — company business counter (v3.1)
// ============================================================
const ROYALTY_TRACK_START = Date.UTC(2026, 11, 5, 18, 30); // 6 Dec 2026 00:00 India time
function dayKeyOf(ts) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}
function needsRoyaltyCount(pkg) {
    if (!pkg || typeof pkg !== 'object' || pkg.royaltyCounted) return false;
    const st = String(pkg.status || '').toLowerCase();
    if ((st !== 'active' && st !== 'completed') || pkg.refunded === true) return false;
    const t = num(pkg.purchaseDate || pkg.timestamp);
    return t >= ROYALTY_TRACK_START && num(pkg.usdtAmount) > 0;
}
async function countRoyaltyBusiness(uid, pkgId) {
    const pkg = packages && packages[pkgId];
    if (!needsRoyaltyCount(pkg)) return;
    const day = dayKeyOf(num(pkg.purchaseDate || pkg.timestamp));
    try {
        await update(ref(db), {
            [`users/${uid}/packages/${pkgId}/royaltyCounted`]: day,
            [`royalty/days/${day}/business`]: increment(num(pkg.usdtAmount)),
            [`royalty/days/${day}/lastUid`]: uid,
            [`royalty/days/${day}/lastPkg`]: pkgId
        });
        if (packages[pkgId]) packages[pkgId].royaltyCounted = day;
    } catch (err) {
        console.warn('Royalty business count will be retried on the next visit:', err && err.message);
    }
}
async function countPendingRoyalty(uid) {
    const ids = Object.keys(packages || {}).filter((k) => needsRoyaltyCount(packages[k])).slice(0, 5);
    for (const id of ids) await countRoyaltyBusiness(uid, id);
}

function todayKey() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(serverNow()));
}
function formatDateTime(ts) {
    const n = num(ts);
    if (!n) return '';
    return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: TIMEZONE }).format(new Date(n));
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
    const text = document.createElement('span');
    text.className = 'toast-msg';
    text.textContent = String(message);
    toast.append(icon, text);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 6000);
}

async function readSmall(path) {
    const snap = await get(ref(db, path));
    return snap.exists() ? snap.val() : null;
}

function initServerOffset() {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const off = onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
            serverOffset = num(snap.val());
            finish();
            setTimeout(() => { try { off(); } catch (_) { /* ignore */ } }, 0);
        }, finish);
        setTimeout(finish, 4000);
    });
}

async function fetchRate() {
    const v = num(await readSmall('settings/rate'));
    if (v > 0) rndPrice = v;
    return v > 0;
}

// ============================================================
// STAKING CALCULATION (unchanged formula)
// ============================================================
function calculateStaking(usdtAmount, price, plan) {
    if (!usdtAmount || usdtAmount <= 0 || !price || price <= 0 || !plan) {
        return { baseRND: 0, bonusRND: 0, totalRND: 0, dailyRelease: 0 };
    }
    const baseRND = round8(usdtAmount / price);
    const bonusRND = round8(baseRND * (plan.bonus / 100));
    const totalRND = round8(baseRND + bonusRND);
    const dailyRelease = round8(totalRND / plan.days);
    return { baseRND, bonusRND, totalRND, dailyRelease };
}

// Splits an amount between wallets. Parts always add up exactly to the total.
function splitPayment(amount, methodKey) {
    const method = PAYMENT_METHODS[methodKey];
    const total = round2(amount);
    const out = { depositWallet: 0, referralWallet: 0, swapWallet: 0 };
    if (!method) return out;
    if (method.parts.length === 1) {
        out[method.parts[0][0]] = total;
    } else {
        const swapPart = round2(total / 2);
        out.swapWallet = swapPart;
        out[method.parts[1][0]] = round2(total - swapPart);
    }
    return out;
}

// ============================================================
// APP SHELL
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
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    detachLive();
    try { await signOut(auth); } catch (_) { /* ignore */ }
    window.location.replace('login.html');
});
onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});

// ============================================================
// REFERRAL COMMISSION (same code as dashboard.js v13)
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


// ============================================================
// ATOMIC PURCHASE
// ============================================================
async function processAtomicPurchase(uid, plan, amount, methodKey, staking, price, att) {
    const method = PAYMENT_METHODS[methodKey];
    if (!method) return { success: false, error: 'Invalid payment method.' };

    const pay = splitPayment(amount, methodKey);
    const paidTotal = round2(pay.depositWallet + pay.referralWallet + pay.swapWallet);
    if (paidTotal !== round2(amount)) return { success: false, error: 'Payment split error. Please try again.' };
    if (pay.swapWallet > round2(amount / 2) + 0.001) return { success: false, error: 'Swap Wallet can pay at most 50%.' };

    const packageId = att.packageId;
    const txId = att.txId;
    let abort = null;

    const result = await runTransaction(ref(db, `users/${uid}`), (cur) => {
        abort = null;
        if (!cur) return cur; // empty cache → SDK retries with server data

        if (cur.banned === true || cur.banned === 'true') { abort = { error: 'Your account has been banned.' }; return; }

        const pkgs = cur.packages || {};
        if (pkgs[packageId]) { abort = { already: true }; return; } // this exact purchase is already saved

        // Duplicate guard: same plan + same amount within 10 seconds
        const now = serverNow();
        for (const k of Object.keys(pkgs)) {
            const p = pkgs[k];
            if (p && p.planId === plan.id && Math.abs(num(p.usdtAmount) - amount) < 0.01 &&
                Math.abs(num(p.timestamp) - now) < DUPLICATE_WINDOW_MS) {
                abort = { error: 'Duplicate purchase detected. Please wait a few seconds and check your package history.' };
                return;
            }
        }

        // Verify EVERY required wallet first
        for (const w of PAY_WALLETS) {
            const need = pay[w];
            if (need <= 0) continue;
            const bal = round2(cur[w]);
            if (bal + 1e-9 < need) {
                abort = { error: 'insufficient', wallet: w, balance: bal, needed: need };
                return;
            }
        }

        // Deduct (never below zero)
        for (const w of PAY_WALLETS) {
            if (pay[w] > 0) cur[w] = Math.max(0, round2(round2(cur[w]) - pay[w]));
        }

        const today = todayKey();
        pkgs[packageId] = {
            planId: plan.id,
            planName: plan.name,
            usdtAmount: round2(amount),
            totalAmount: round2(amount),
            depositWalletPaid: pay.depositWallet,
            referralWalletPaid: pay.referralWallet,
            swapWalletPaid: pay.swapWallet,
            paymentMethod: methodKey,
            totalRND: staking.totalRND,
            remainingRND: staking.totalRND,
            releasedRND: 0,
            dailyRelease: staking.dailyRelease,
            planDays: plan.days,
            bonusPercent: plan.bonus,
            status: 'active',
            purchaseDate: now,
            timestamp: now,
            lastReleaseDate: today, // first release = tomorrow
            rndPriceAtTime: price,
            txId: txId,
            commissionProcessed: false
        };
        cur.packages = pkgs;
        cur.lockedRND = round8(num(cur.lockedRND) + staking.totalRND);
        cur.totalStake = round2(num(cur.totalStake) + amount);

        const paidFrom = PAY_WALLETS.filter((w) => pay[w] > 0)
            .map((w) => `${WALLET_INFO[w].name} $${pay[w].toFixed(2)}`).join(' + ');
        const txs = cur.transactions || {};
        txs[txId] = {
            type: 'package',
            packageId,
            amount: round2(amount),
            currency: 'USDT',
            totalAmount: round2(amount),
            depositWalletPaid: pay.depositWallet,
            referralWalletPaid: pay.referralWallet,
            swapWalletPaid: pay.swapWallet,
            paymentMethod: methodKey,
            rndReceived: staking.totalRND,
            planName: plan.name,
            dailyRelease: staking.dailyRelease,
            planDays: plan.days,
            bonusPercent: plan.bonus,
            rate: price,
            timestamp: now,
            date: today,
            status: 'completed',
            txId,
            description: `Purchased ${plan.name} - ${staking.totalRND.toFixed(2)} RND locked (paid: ${paidFrom})`
        };
        cur.transactions = txs;
        return cur;
    });

    if (result.committed) {
        const data = result.snapshot.val() || {};
        if (data.packages && data.packages[packageId]) {
            packages = data.packages;
            PAY_WALLETS.forEach((w) => { wallets[w] = round2(data[w]); });
            return { success: true, packageId, pay };
        }
        return { success: false, error: 'Purchase could not be verified. Please check Package History before trying again.' };
    }
    if (abort && abort.already) return { success: true, packageId, pay, already: true };
    if (abort && abort.error === 'insufficient') {
        return { success: false, error: `Insufficient ${WALLET_INFO[abort.wallet].name} balance. You have ${fmtUsd(abort.balance)}, need ${fmtUsd(abort.needed)}.` };
    }
    return { success: false, error: (abort && abort.error) || 'Purchase was cancelled. No balance was deducted.' };
}

// ============================================================
// VALIDATION + LIVE SUMMARY
// ============================================================
function currentAmount() {
    const raw = $('payAmount')?.value || '';
    if (raw === '') return NaN;
    return parseFloat(raw);
}

function validate() {
    const amount = currentAmount();
    const res = { ok: false, amount: 0, errors: [], pay: null, staking: null };
    if (!selectedPlan) { res.errors.push('Please select a plan first.'); return res; }
    if (!isFinite(amount) || amount <= 0) { res.errors.push('Enter the package amount.'); return res; }
    if (Math.abs(round2(amount) - amount) > 1e-9) { res.errors.push('Maximum 2 decimals allowed.'); return res; }
    res.amount = round2(amount);
    if (res.amount < selectedPlan.minAmount) res.errors.push(`Minimum for ${selectedPlan.name} is $${selectedPlan.minAmount}.`);
    if (!(rndPrice > 0)) res.errors.push('RND rate is not available. Please refresh.');

    res.pay = splitPayment(res.amount, selectedMethod);
    for (const w of PAY_WALLETS) {
        if (res.pay[w] > 0 && round2(wallets[w]) + 1e-9 < res.pay[w]) {
            res.errors.push(`Insufficient ${WALLET_INFO[w].name}: you have ${fmtUsd(wallets[w])}, need ${fmtUsd(res.pay[w])} (short by ${fmtUsd(res.pay[w] - round2(wallets[w]))}).`);
        }
    }
    res.staking = calculateStaking(res.amount, rndPrice, selectedPlan);
    res.ok = res.errors.length === 0;
    return res;
}

function breakdownHtml(v, forConfirm) {
    const rows = [];
    rows.push(`<div class="bp-row"><span class="k">Plan</span><span class="v">${escapeHtml(selectedPlan ? selectedPlan.name : '—')}</span></div>`);
    rows.push(`<div class="bp-row"><span class="k">Package price</span><span class="v">${v.amount > 0 ? fmtUsd(v.amount) : '—'}</span></div>`);
    if (v.pay) {
        for (const w of PAY_WALLETS) {
            if (v.pay[w] <= 0) continue;
            const bal = round2(wallets[w]);
            const enough = bal + 1e-9 >= v.pay[w];
            const after = forConfirm ? '' : `<small class="${enough ? 'good' : 'bad'}">Balance ${fmtUsd(bal)}${enough ? '' : ' • short ' + fmtUsd(v.pay[w] - bal)}</small>`;
            const pct = v.amount > 0 ? Math.round(v.pay[w] / v.amount * 100) : 0;
            rows.push(`<div class="bp-row"><span class="k"><span class="dot" style="--c:${WALLET_INFO[w].c}"></span>${WALLET_INFO[w].name} (${pct}%)</span><span class="v">${fmtUsd(v.pay[w])}${after}</span></div>`);
        }
    }
    if (v.staking && v.staking.totalRND > 0) {
        rows.push(`<div class="bp-row rnd"><span class="k">You will receive</span><span class="v">${fmtRnd(v.staking.totalRND, 2)}<small>${fmtRnd(v.staking.baseRND, 2)} + ${selectedPlan.bonus}% bonus</small></span></div>`);
        rows.push(`<div class="bp-row rnd"><span class="k">Daily release</span><span class="v">${fmtRnd(v.staking.dailyRelease)}<small>for ${selectedPlan.days} days, from tomorrow</small></span></div>`);
    }
    rows.push(`<div class="bp-row total"><span class="k">Total payment</span><span class="v">${v.amount > 0 ? fmtUsd(v.amount) : '—'}</span></div>`);
    return rows.join('');
}

function updateSummary() {
    const v = validate();
    const box = $('summaryRows');
    if (box) box.innerHTML = breakdownHtml(v, false);

    const amountErr = $('amountError');
    const amount = currentAmount();
    if (amountErr) {
        let msg = '';
        if (selectedPlan && isFinite(amount) && amount > 0 && round2(amount) < selectedPlan.minAmount) msg = `Minimum for ${selectedPlan.name} is $${selectedPlan.minAmount}.`;
        amountErr.textContent = msg;
        amountErr.classList.toggle('show', !!msg);
    }

    const alertBox = $('buyAlert');
    if (alertBox) {
        const walletErrors = v.errors.filter((e) => e.startsWith('Insufficient') || e.startsWith('RND rate'));
        alertBox.innerHTML = walletErrors.length ? `<i class="bi bi-exclamation-triangle"></i><span>${walletErrors.map(escapeHtml).join('<br>')}</span>` : '';
        alertBox.className = 'alert-box error' + (walletErrors.length ? ' show' : '');
    }

    const btn = $('buyBtn');
    if (btn && !isPurchasing) {
        btn.disabled = !v.ok;
        btn.innerHTML = selectedPlan
            ? `<i class="bi bi-check-circle"></i>Buy ${escapeHtml(selectedPlan.name)}${v.amount > 0 ? ' • ' + fmtUsd(v.amount) : ''}`
            : '<i class="bi bi-hand-index"></i>Select a plan';
    }
    const hint = $('buyHint');
    if (hint) {
        hint.textContent = !selectedPlan ? 'Select a plan above to continue.'
            : v.ok ? 'Review the breakdown, then press Buy.'
            : (v.errors[0] || '');
    }

    // Disable payment methods the user clearly cannot afford (still selectable to see why)
    document.querySelectorAll('.pay-method').forEach((el) => {
        const key = el.dataset.method;
        el.classList.toggle('selected', key === selectedMethod);
        if (v.amount > 0) {
            const p = splitPayment(v.amount, key);
            const ok = PAY_WALLETS.every((w) => p[w] <= 0 || round2(wallets[w]) + 1e-9 >= p[w]);
            el.classList.toggle('disabled', !ok);
        } else {
            el.classList.remove('disabled');
        }
    });
}

// ============================================================
// RENDER
// ============================================================
function renderWallets() {
    const map = { depositWallet: 'bpDeposit', referralWallet: 'bpReferral', swapWallet: 'bpSwap' };
    for (const [w, id] of Object.entries(map)) {
        const el = $(id);
        if (el) el.textContent = fmtUsd(wallets[w]);
    }
}

function packageCardHtml(p) {
    const total = num(p.totalRND);
    const released = num(p.releasedRND);
    const remaining = num(p.remainingRND);
    const progress = total > 0 ? Math.min(100, released / total * 100) : 0;
    const active = p.status === 'active';
    const paid = [];
    if (num(p.depositWalletPaid) > 0) paid.push(`Deposit ${fmtUsd(p.depositWalletPaid)}`);
    if (num(p.referralWalletPaid) > 0) paid.push(`Referral ${fmtUsd(p.referralWalletPaid)}`);
    if (num(p.swapWalletPaid) > 0) paid.push(`Swap ${fmtUsd(p.swapWalletPaid)}`);
    return `
      <div class="pkg-item">
        <div class="pkg-top">
          <div>
            <div class="pkg-name">${escapeHtml(p.planName || 'Package')}</div>
            <div class="pkg-date">${escapeHtml(formatDateTime(p.purchaseDate || p.timestamp))}</div>
            <span class="pkg-status ${active ? 'active' : 'completed'}"><i class="bi ${active ? 'bi-play-circle' : 'bi-check-circle'}"></i>${active ? 'Active' : 'Completed'}</span>
          </div>
          <div class="pkg-amount">${fmtUsd(p.usdtAmount)}<small>${fmtRnd(total, 2)}</small></div>
        </div>
        <div class="pkg-progress" title="${progress.toFixed(1)}% released"><i style="width:${progress.toFixed(2)}%"></i></div>
        <div class="pkg-meta">
          <span>Released <b>${fmtRnd(released, 2)}</b> (${progress.toFixed(1)}%)</span>
          ${remaining > 0 ? `<span>Remaining <b>${fmtRnd(remaining, 2)}</b></span>` : ''}
          ${p.dailyRelease ? `<span>Daily <b>${fmtRnd(p.dailyRelease)}</b></span>` : ''}
          ${p.planDays ? `<span><b>${escapeHtml(p.planDays)}</b> days</span>` : ''}
          ${p.rndPriceAtTime ? `<span>Rate <b>$${num(p.rndPriceAtTime).toFixed(4)}</b></span>` : ''}
        </div>
        ${paid.length ? `<div class="pkg-paid">${paid.map((t) => `<span>${escapeHtml(t)}</span>`).join('')}</div>` : ''}
      </div>`;
}

function renderHistory() {
    const box = $('pkgHistory');
    if (!box) return;
    const list = Object.keys(packages || {})
        .map((k) => ({ id: k, ...(packages[k] || {}) }))
        .filter((p) => p && typeof p === 'object')
        .sort((a, b) => num(b.timestamp || b.purchaseDate) - num(a.timestamp || a.purchaseDate));
    const count = $('pkgCount');
    if (count) count.textContent = String(list.length);
    if (!list.length) {
        box.innerHTML = '<div class="empty"><i class="bi bi-box-seam"></i>No packages purchased yet.</div>';
        return;
    }
    const shown = list.slice(0, historyShown);
    box.innerHTML = `<div class="pkg-list">${shown.map(packageCardHtml).join('')}</div>` +
        (list.length > historyShown ? `<button type="button" class="btn-outline-custom load-more" id="loadMorePkgs">Load more (${list.length - historyShown} more)</button>` : '');
    $('loadMorePkgs')?.addEventListener('click', () => { historyShown += HISTORY_PAGE; renderHistory(); });
}

function renderPage() {
    $('packageContent').innerHTML = `
      <section class="bp-wallets" aria-label="Wallet balances">
        <div class="bp-wallet deposit"><div class="wi"><i class="bi bi-wallet2"></i></div><div><div class="wl">Deposit Wallet</div><div class="wv" id="bpDeposit">${fmtUsd(wallets.depositWallet)}</div></div></div>
        <div class="bp-wallet referral"><div class="wi"><i class="bi bi-people"></i></div><div><div class="wl">Referral Wallet</div><div class="wv" id="bpReferral">${fmtUsd(wallets.referralWallet)}</div></div></div>
        <div class="bp-wallet swap"><div class="wi"><i class="bi bi-arrow-repeat"></i></div><div><div class="wl">Swap Wallet</div><div class="wv" id="bpSwap">${fmtUsd(wallets.swapWallet)}</div></div></div>
      </section>

      <section class="section">
        <div class="section-head"><h2><i class="bi bi-layers"></i>1. Choose a plan</h2><span class="text-muted" style="font-size:.82rem">1 RND = $${num(rndPrice).toFixed(4)}</span></div>
        <div class="plan-grid">
          ${PLANS.map((plan) => {
              const ex = calculateStaking(plan.minAmount, rndPrice, plan);
              return `
              <button type="button" class="plan-card ${plan.css}" data-plan-id="${plan.id}" aria-pressed="false">
                <span class="pc-check"><i class="bi bi-check-lg"></i></span>
                <span class="pc-name">${escapeHtml(plan.name)}</span>
                <span class="pc-bonus">${plan.bonus}%<small>bonus</small></span>
                <span class="pc-min">Minimum <b>$${plan.minAmount}</b> • ${plan.days} days</span>
                <ul>
                  <li><i class="bi bi-check-circle-fill"></i>${plan.bonus}% bonus RND</li>
                  <li><i class="bi bi-check-circle-fill"></i>Fixed daily release</li>
                  <li><i class="bi bi-check-circle-fill"></i>${plan.days} days lock</li>
                  <li><i class="bi bi-check-circle-fill"></i>Pending release support</li>
                </ul>
                <span class="pc-example">$${plan.minAmount} → <b>${fmtRnd(ex.totalRND, 2)}</b> • Daily <b>${fmtRnd(ex.dailyRelease)}</b></span>
              </button>`;
          }).join('')}
        </div>
      </section>

      <section class="section buy-layout">
        <div class="card-glass">
          <div class="section-head"><h2><i class="bi bi-cash-coin"></i>2. Amount &amp; payment</h2></div>

          <label class="field-label" for="payAmount">Package amount</label>
          <div class="amount-wrap">
            <span class="cur">$</span>
            <input type="number" id="payAmount" class="amount-input" placeholder="0.00" min="10" step="0.01" inputmode="decimal" autocomplete="off" disabled>
            <span class="unit">USDT</span>
          </div>
          <div class="quick-amounts" id="quickAmounts"></div>
          <div class="field-error" id="amountError"></div>

          <label class="field-label" style="margin-top:18px">Pay with</label>
          <div class="pay-methods" role="radiogroup" aria-label="Payment method">
            ${Object.entries(PAYMENT_METHODS).map(([key, m]) => `
              <label class="pay-method ${key === selectedMethod ? 'selected' : ''}" data-method="${key}">
                <input type="radio" name="payMethod" value="${key}" ${key === selectedMethod ? 'checked' : ''}>
                <span class="pm-title"><span class="pm-dots">${m.parts.map(([w]) => `<span style="--c:${WALLET_INFO[w].c}"></span>`).join('')}</span><span>${escapeHtml(m.label)}</span>${m.parts.length > 1 ? '<span class="pm-tag">50 / 50</span>' : ''}</span>
                <span class="pm-sub">${escapeHtml(m.sub)}</span>
              </label>`).join('')}
          </div>
          <p class="text-muted" style="font-size:.78rem;margin-top:10px"><i class="bi bi-info-circle"></i> Swap Wallet can pay a maximum of 50%. The other 50% comes from your Deposit or Referral Wallet.</p>
        </div>

        <div class="card-glass">
          <div class="section-head"><h2><i class="bi bi-receipt-cutoff"></i>3. Payment breakdown</h2></div>
          <div class="bp-rows" id="summaryRows"></div>
          <div class="alert-box error" id="buyAlert" role="alert"></div>
          <button type="button" class="btn-primary-custom buy-btn" id="buyBtn" disabled><i class="bi bi-hand-index"></i>Select a plan</button>
          <div class="buy-hint" id="buyHint">Select a plan above to continue.</div>
        </div>
      </section>

      <section class="section card-glass">
        <div class="section-head"><h2><i class="bi bi-clock-history"></i>Package History <span class="badge" style="font-size:.72rem;padding:2px 8px;border-radius:99px;background:var(--rnd-green-soft);color:var(--rnd-mint)" id="pkgCount">0</span></h2><a href="invoice.html">Invoices</a></div>
        <div id="pkgHistory"></div>
      </section>
    `;

    if ($('rateChipValue')) $('rateChipValue').textContent = `1 RND = $${num(rndPrice).toFixed(4)}`;
    bindPageEvents();
    renderHistory();
    updateSummary();
}

function selectPlan(planId) {
    const plan = PLANS.find((p) => p.id === planId);
    if (!plan) return;
    selectedPlan = plan;
    attempt = null;
    document.querySelectorAll('.plan-card').forEach((c) => {
        const on = c.dataset.planId === planId;
        c.classList.toggle('selected', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const input = $('payAmount');
    if (input) {
        input.disabled = false;
        input.min = String(plan.minAmount);
        if (!input.value || num(input.value) < plan.minAmount) input.value = String(plan.minAmount);
    }
    const qa = $('quickAmounts');
    if (qa) {
        const amounts = [plan.minAmount, plan.minAmount * 2, plan.minAmount * 5, plan.minAmount * 10];
        qa.innerHTML = amounts.map((a) => `<button type="button" data-amt="${a}">$${a}</button>`).join('');
        qa.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
            input.value = b.dataset.amt;
            attempt = null;
            updateSummary();
        }));
    }
    updateSummary();
    if (window.innerWidth < 1100) $('payAmount')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function bindPageEvents() {
    document.querySelectorAll('.plan-card').forEach((c) => c.addEventListener('click', () => selectPlan(c.dataset.planId)));
    $('payAmount')?.addEventListener('input', () => { attempt = null; updateSummary(); });
    document.querySelectorAll('input[name="payMethod"]').forEach((r) => r.addEventListener('change', () => {
        selectedMethod = r.value;
        attempt = null;
        updateSummary();
    }));
    $('buyBtn')?.addEventListener('click', openConfirm);
}

// ============================================================
// CONFIRM + BUY
// ============================================================
function openConfirm() {
    if (isPurchasing) return;
    const v = validate();
    if (!v.ok) { showToast(v.errors[0] || 'Please check the form.', 'error'); return; }
    $('confirmBody').innerHTML = breakdownHtml(v, true);
    $('confirmModal')?.classList.add('open');
    $('cfConfirm')?.focus();
}
function closeConfirm() { $('confirmModal')?.classList.remove('open'); }

function setBuyBusy(busy) {
    const btn = $('buyBtn');
    const cf = $('cfConfirm');
    if (busy) {
        if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Processing...'; }
        if (cf) { cf.disabled = true; cf.innerHTML = '<span class="spinner-border spinner-border-sm"></span> Processing...'; }
    } else {
        if (cf) { cf.disabled = false; cf.innerHTML = '<i class="bi bi-check2-circle"></i>Confirm &amp; Buy'; }
        updateSummary();
    }
}

async function confirmPurchase() {
    if (isPurchasing) return;
    isPurchasing = true;
    setBuyBusy(true);

    try {
        // Fresh rate right before purchase (same as before)
        const rateOk = await fetchRate();
        if (!rateOk) throw new Error('RND rate is not available. Please try again.');

        const v = validate();
        if (!v.ok) { showToast(v.errors[0], 'error'); return; }

        // One ID per purchase attempt: a retry of the same attempt can never create a second package
        const key = `${selectedPlan.id}|${v.amount}|${selectedMethod}`;
        if (!attempt || attempt.key !== key) {
            attempt = { key, packageId: 'pkg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10), txId: 'tx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10) };
        }

        const staking = calculateStaking(v.amount, rndPrice, selectedPlan);
        const res = await processAtomicPurchase(currentUserId, selectedPlan, v.amount, selectedMethod, staking, rndPrice, attempt);

        if (!res.success) {
            showToast(res.error, 'error');
            if (/Duplicate|banned/.test(res.error)) attempt = null;
            return;
        }

        closeConfirm();
        const doneAttempt = attempt;
        attempt = null;
        showToast(`${selectedPlan.name} purchased! ${fmtRnd(staking.totalRND, 2)} locked. Daily release ${fmtRnd(staking.dailyRelease)} starts tomorrow.`, 'success');

        // Commission (same safe method as dashboard; dashboard retries if this is interrupted)
        try {
            await processReferralCommission(currentUserId, res.packageId || doneAttempt.packageId);
        } catch (err) {
            console.warn('Commission will be retried by the dashboard:', err);
        }

        // Diamond Royalty: add this package to today's company business (once)
        await countRoyaltyBusiness(currentUserId, res.packageId || doneAttempt.packageId);

        historyShown = HISTORY_PAGE;
        renderHistory();
        renderWallets();
        if ($('payAmount')) $('payAmount').value = String(selectedPlan.minAmount);
    } catch (err) {
        console.error('Purchase error:', err);
        const msg = String(err && err.message || '');
        showToast(/network|offline|disconnect/i.test(msg)
            ? 'Network problem. Please check Package History before trying again - if the package is not there, nothing was deducted.'
            : (msg || 'Purchase failed. No balance was deducted.'), 'error');
    } finally {
        isPurchasing = false;
        setBuyBusy(false);
    }
}

$('cfConfirm')?.addEventListener('click', confirmPurchase);
$('cfCancel')?.addEventListener('click', () => { if (!isPurchasing) closeConfirm(); });
$('confirmModal')?.addEventListener('click', (e) => { if (e.target.id === 'confirmModal' && !isPurchasing) closeConfirm(); });
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (!isPurchasing) closeConfirm();
        closeSidebar();
    }
});

// ============================================================
// LIVE WALLETS (3 tiny listeners)
// ============================================================
function attachLive(uid) {
    detachLive();
    for (const w of PAY_WALLETS) {
        liveUnsubs.push(onValue(ref(db, `users/${uid}/${w}`), (s) => {
            wallets[w] = round2(s.exists() ? s.val() : 0);
            renderWallets();
            if (!isPurchasing) updateSummary();
        }, (err) => console.warn('Wallet listener:', w, err)));
    }
}
function detachLive() {
    liveUnsubs.forEach((off) => { try { off(); } catch (_) { /* ignore */ } });
    liveUnsubs = [];
}
window.addEventListener('pagehide', detachLive);

// ============================================================
// INIT
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        detachLive();
        window.location.replace('login.html');
        return;
    }
    if (started) return;
    started = true;
    currentUserId = user.uid;

    try {
        await initServerOffset();
        const [banned, name, level1, dep, refw, swp, pkgs, rateOk] = await Promise.all([
            readSmall(`users/${user.uid}/banned`),
            readSmall(`users/${user.uid}/name`),
            readSmall(`users/${user.uid}/teamStructure/level1`),
            readSmall(`users/${user.uid}/depositWallet`),
            readSmall(`users/${user.uid}/referralWallet`),
            readSmall(`users/${user.uid}/swapWallet`),
            readSmall(`users/${user.uid}/packages`),
            fetchRate()
        ]);

        if (banned === true || banned === 'true') {
            showToast('Your account has been banned.', 'error');
            try { await signOut(auth); } catch (_) { /* ignore */ }
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }

        const display = name || user.displayName || 'User';
        if ($('sidebarName')) $('sidebarName').textContent = display;
        if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + user.uid;
        if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(display).trim().charAt(0) || 'U').toUpperCase();
        if ($('referralBadge')) $('referralBadge').textContent = String(num(level1));

        wallets = { depositWallet: round2(dep), referralWallet: round2(refw), swapWallet: round2(swp) };
        packages = pkgs || {};
        if (!rateOk) showToast('RND rate is not available right now. Purchases are paused.', 'error');

        renderPage();
        attachLive(user.uid);
        countPendingRoyalty(user.uid); // retry any package not yet added to royalty business

        // Pre-select a plan from ?plan=6months / 12months / 18months
        const pre = new URLSearchParams(location.search).get('plan');
        if (pre && PLANS.some((p) => p.id === pre)) selectPlan(pre);
    } catch (error) {
        console.error('Error loading packages:', error);
        started = false;
        $('packageContent').innerHTML = `
          <div class="state-box">
            <i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>
            <h4>Error Loading Page</h4>
            <p>${escapeHtml(error.message || 'Please check your internet connection.')}</p>
            <button class="btn-primary-custom" type="button" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i>Refresh</button>
          </div>`;
    }
});

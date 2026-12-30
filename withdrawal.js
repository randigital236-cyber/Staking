// ============================================================
// 🔥 WITHDRAWAL PAGE LOGIC - RND STAKING (v13 - Security PIN + E-mail code)
// v13 (30 Dec 2026): every withdrawal needs the 8-digit PIN AND a 6-digit
//            code e-mailed by the server (otpSend). Both checked by the server.
// ============================================================
// v12 (22 Dec 2026):
//   [SECURITY] The old withdrawal password is replaced by the 8-digit
//            Security PIN (security-pin.js). The SERVER checks the PIN
//            (5 wrong → 30 min lock). Forgot PIN = secure e-mail link.
//            Changing the saved address also needs the PIN (server check).
//            Everything else (fees, limits, Auto Pay, records) unchanged.
// v11 (8 Dec 2026):
//   [SERVER] The withdrawal is done by the Cloud Function withdrawRequest:
//            balance check, withdrawal password check (5 wrong → 10 min
//            lock), wallet debit, records — all on the server. A retry with
//            the same request ID never withdraws twice.
//   [AUTO PAY] Small withdrawals (admin setting, default ≤50 USDT / ≤50 RND
//            per day) can be paid from the company hot wallet when the admin
//            switches Auto Pay ON. The page does NOT mention Auto Pay to users:
//            it always says "within 2 to 24 hours" and shows "Approved".
//   [SECURITY] If you logged in more than ~13 minutes ago, the password box
//            also asks your ACCOUNT (login) password once (the server needs
//            a fresh login for every withdrawal).
//   [ADMIN]  A wallet closed by the admin (e.g. RND) shows "Closed".
//   Same design, same fees, same minimums, same history, same saved address.
// ============================================================
// v10 (vs v9.2):
//   [NEW] Automatic withdrawal fees (owner's rules, one config below):
//         RND Wallet 5% (min 5 RND) • Referral Wallet 5% (min 20 USDT)
//         Swap Wallet 20% (min 10 USDT)  ← NEW wallet
//   [NEW] The full requested amount is deducted from the wallet; the fee
//         is recorded separately; admin pays ONLY netAmount.
//         Records store: requestedAmount, feePercentage, feeAmount,
//         netAmount, amountToPay, currency, walletType, walletAddress,
//         status, timestamp, withdrawalId (+ deductedAmount /
//         deductedFromWallet so a rejected request refunds the right
//         wallet and the full amount).
//   [NEW] "You will receive" preview updates as you type.
//   [NEW] New design (same app shell as the dashboard), no Bootstrap.
//   Unchanged: lock, atomic debit, recovery, withdrawal password +
//   brute-force lock, saved address, history index, old records.
// ============================================================
// v9.1 (vs v9.0):
//   [FIX] "Index not defined ... users/$uid/transactions" error GONE.
//         Firebase rules are NOT changed. History no longer uses
//         orderByChild('type'); it uses a small key-ordered node
//         users/{uid}/withdrawalIndex (orderByKey needs NO index rule)
//         and then reads only the (max 20) transactions it points to.
//   [FIX] Old users: one-time migration builds the index (flag:
//         users/{uid}/withdrawalIndexReady). After that, zero big reads.
//   [NEW] Every new withdrawal also writes withdrawalIndex/{id} in the
//         same atomic update as the transaction record.
// Everything else (lock, atomic debit, recovery, password) = v9.0.
// ============================================================

import { initializeApp } from "firebase/app";
import {
    getAuth,
    onAuthStateChanged,
    signOut,
    EmailAuthProvider,
    reauthenticateWithCredential
} from "firebase/auth";
import {
    getDatabase, ref, get, set, update, push, runTransaction, remove,
    query, orderByKey, limitToLast, onValue
} from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";
import { createPinKit } from "./security-pin.js?v=20261230";

// ============================================================
// 🔥 FIREBASE CONFIG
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
const fns = getFunctions(app, 'asia-southeast1');
// v11: 8-digit Security PIN (server-checked) replaces the withdrawal password
let pinKit = null;
const BSCSCAN_TX = 'https://bscscan.com/tx/';
const FRESH_LOGIN_MS = 13 * 60 * 1000;   // server allows 15 min — ask a little earlier

// ============================================================
// 🔥 CONSTANTS
// ============================================================
// ⚙️ ONE PLACE to change minimums and fees
const WITHDRAW_CONFIG = {
    rndWallet:      { min: 5,  feePercent: 5,  currency: 'RND',  label: 'RND Wallet',      display: 'RND Wallet (RND - BEP20)',       decimals: 4, icon: 'bi-coin',         css: 'rnd' },
    referralWallet: { min: 20, feePercent: 5,  currency: 'USDT', label: 'Referral Wallet', display: 'Referral Wallet (USDT - BEP20)',  decimals: 2, icon: 'bi-people',       css: 'referral' },
    swapWallet:     { min: 10, feePercent: 20, currency: 'USDT', label: 'Swap Wallet',     display: 'Swap Wallet (USDT - BEP20)',      decimals: 2, icon: 'bi-arrow-repeat', css: 'swap' }
};
const WALLET_ORDER = ['rndWallet', 'referralWallet', 'swapWallet'];

const BEP20_REGEX = /^0x[a-fA-F0-9]{40}$/;
const AMOUNT_REGEX = /^\d+(\.\d{1,8})?$/;
const PASSWORD_MIN_LEN = 6;

const LOCK_TTL = 30 * 60 * 1000;
const RECONCILE_MIN_AGE = 2 * 60 * 1000;
const PASSWORD_LOCK_MS = 10 * 60 * 1000;
const HISTORY_LIMIT = 20;
const OP_TIMEOUT = 20000;

const USER_FIELDS = [
    'username', 'referralCode', 'name', 'totalReferrals',
    'depositWallet', 'referralWallet', 'rndWallet', 'swapWallet', 'lockedRND', 'banned', 'uid'
];

// ============================================================
// 🔥 STATE
// ============================================================
const state = {
    user: null,
    userData: null,
    withdrawals: [],
    settings: null,
    selectedWallet: 'rndWallet',
    initUid: null
};

let isSubmitting = false;
let wdSettings = { autoPay: false, limitUSDT: 50, limitRND: 50, enabled: { rndWallet: true, referralWallet: true, swapWallet: true }, closedMessage: '' };
let currentAttempt = null;   // { key, requestId } — same request ID when the same withdrawal is retried
let pendingSummaryHtml = '';
let addressChangeMode = false;
let savedAddress = '';

// ============================================================
// 🔐 HASH (unchanged — existing passwords keep working)
// ============================================================
function hashWithdrawalPassword(uid, password) {
    const input = `rnd_${uid}_${password}_stake_v6`;
    let hash = 5381;
    for (let i = 0; i < input.length; i++) {
        hash = ((hash << 5) + hash) + input.charCodeAt(i);
        hash = hash & 0xffffffff;
    }
    let h2 = 52711;
    for (let i = input.length - 1; i >= 0; i--) {
        h2 = ((h2 << 5) + h2) ^ input.charCodeAt(i);
        h2 = h2 & 0xffffffff;
    }
    const part1 = (hash >>> 0).toString(16).padStart(8, '0');
    const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
    return `wd_${part1}${part2}`;
}

// ============================================================
// 🔥 UTILITY
// ============================================================
function roundTo8(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 100000000) / 100000000;
}

function roundToDp(v, dp) {
    const f = Math.pow(10, dp);
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * f) / f;
}

// Fee is calculated automatically. net = requested - fee (never negative).
function calcFee(walletType, requested) {
    const cfg = WITHDRAW_CONFIG[walletType];
    const req = roundTo8(requested);
    if (!cfg || !(req > 0)) return { requested: 0, feePercent: 0, fee: 0, net: 0 };
    const fee = roundToDp(req * cfg.feePercent / 100, cfg.decimals);
    const net = Math.max(0, roundToDp(req - fee, 8));
    return { requested: req, feePercent: cfg.feePercent, fee, net };
}

function fmtAmt(v, cfg) {
    const dp = cfg ? cfg.decimals : 4;
    return Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: Math.max(dp, 8) });
}

function randomId(len = 8) {
    return Math.random().toString(36).slice(2, 2 + len);
}

function generateRequestId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'wd_req_' + Date.now() + '_' + randomId(9);
}

function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function withTimeout(promise, ms = OP_TIMEOUT) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const e = new Error('Request timed out');
            e.code = 'TIMEOUT';
            reject(e);
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function formatPlain(n) {
    return roundTo8(n).toFixed(8).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function showToast(message, type = 'success', duration) {
    const container = document.getElementById('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast-custom ${type}`;

    const icons = {
        success: 'bi-check-circle-fill',
        error: 'bi-x-octagon-fill',
        info: 'bi-info-circle-fill',
        warning: 'bi-exclamation-triangle-fill'
    };
    const colors = {
        success: '#2ecc71',
        error: '#f87171',
        info: '#60a5fa',
        warning: '#fbbf24'
    };

    const icon = document.createElement('i');
    icon.className = `bi ${icons[type] || icons.info}`;
    icon.style.color = colors[type] || colors.info;

    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = message;

    toast.appendChild(icon);
    toast.appendChild(msg);
    container.appendChild(toast);

    const ms = duration || (type === 'error' ? 8000 : type === 'warning' ? 7000 : 5000);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(100%)';
        setTimeout(() => toast.remove(), 300);
    }, ms);
}

function setBusy(busy) {
    const btn = document.getElementById('withdrawBtn');
    if (!btn) return;
    btn.disabled = !!busy;
    btn.innerHTML = busy
        ? '<span class="spinner-border spinner-border-sm me-2" role="status"></span>Processing...'
        : '<i class="bi bi-arrow-up-circle"></i> <span>Submit Withdrawal</span>';
}

function releaseSubmit() {
    isSubmitting = false;
    setBusy(false);
}

// ============================================================
// 👁️ PASSWORD EYE TOGGLE
// ============================================================
function attachPasswordEyeToggles() {
    const pairs = [
        ['withdrawPasswordInput', 'toggleWdPwd1'],
        ['withdrawPasswordConfirm', 'toggleWdPwd2'],
        ['withdrawAccountPassword', 'toggleWdAcc'],
        ['fpAccountPassword', 'toggleFpAcc'],
        ['fpNewPassword', 'toggleFpNew'],
        ['fpConfirmPassword', 'toggleFpConfirm']
    ];

    pairs.forEach(([inputId, btnId]) => {
        const input = document.getElementById(inputId);
        const btn = document.getElementById(btnId);
        if (!input || !btn) return;
        if (btn.dataset.eyeBound === '1') return;
        btn.dataset.eyeBound = '1';

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const isPassword = input.type === 'password';
            input.type = isPassword ? 'text' : 'password';
            const icon = btn.querySelector('i');
            if (icon) icon.className = isPassword ? 'bi bi-eye-slash' : 'bi bi-eye';
            btn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
            input.focus();
        });
    });
}

// ============================================================
// 🔥 SIDEBAR
// ============================================================
const sidebarPanel = document.getElementById('sidebarPanel');
const sidebarOverlay = document.getElementById('sidebarOverlay');
const sidebarToggle = document.getElementById('sidebarToggle');
const sidebarClose = document.getElementById('sidebarClose');

function openSidebar() {
    if (!sidebarPanel || !sidebarOverlay) return;
    sidebarPanel.classList.add('open');
    sidebarOverlay.classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeSidebar() {
    if (!sidebarPanel || !sidebarOverlay) return;
    sidebarPanel.classList.remove('open');
    sidebarOverlay.classList.remove('active');
    document.body.style.overflow = '';
}

if (sidebarToggle) sidebarToggle.addEventListener('click', openSidebar);
document.getElementById('bottomMenuBtn')?.addEventListener('click', openSidebar);
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
if (sidebarClose) sidebarClose.addEventListener('click', closeSidebar);
if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeSidebar);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });

const logoutBtn = document.getElementById('logoutBtnSidebar');
if (logoutBtn) {
    logoutBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        try { await signOut(auth); } catch (err) { console.error('Logout error:', err); }
        window.location.href = 'login.html';
    });
}

// ============================================================
// 🔥 DATA READS (small, targeted)
// ============================================================
async function getUserSummary(uid) {
    const snaps = await Promise.all(
        USER_FIELDS.map((f) => get(ref(db, `users/${uid}/${f}`)))
    );
    const data = {};
    let any = false;
    USER_FIELDS.forEach((f, i) => {
        if (snaps[i].exists()) { data[f] = snaps[i].val(); any = true; }
    });
    return any ? data : null;
}

async function getBalance(uid, walletType) {
    const snap = await get(ref(db, `users/${uid}/${walletType}`));
    return roundTo8(snap.exists() ? snap.val() : 0);
}

// ------------------------------------------------------------
// WITHDRAWAL HISTORY — works WITHOUT any new Firebase rule/index.
// users/{uid}/withdrawalIndex/{withdrawalId} = timestamp
// withdrawalId = "wd_<13-digit-time>_xxxx" -> key order == time order,
// so orderByKey()+limitToLast() returns the newest N with no index rule.
// ------------------------------------------------------------
async function migrateLegacyWithdrawalIndex(uid) {
    // returns true if a migration actually ran
    // Runs ONCE per user (flag). Old users only: reads their transactions
    // one time and builds the index. Never again after that.
    const flagSnap = await get(ref(db, `users/${uid}/withdrawalIndexReady`));
    if (flagSnap.exists()) return false;

    const snap = await get(ref(db, `users/${uid}/transactions`));
    const updates = {};
    snap.forEach((child) => {
        const tx = child.val();
        if (tx && tx.type === 'withdrawal') {
            updates[`users/${uid}/withdrawalIndex/${child.key}`] = Number(tx.timestamp) || 1;
        }
    });
    updates[`users/${uid}/withdrawalIndexReady`] = true;
    await update(ref(db), updates);
    return true;
}

async function getWithdrawalHistory(uid) {
    const idxSnap = await get(query(
        ref(db, `users/${uid}/withdrawalIndex`),
        orderByKey(),
        limitToLast(HISTORY_LIMIT)
    ));

    const ids = [];
    idxSnap.forEach((child) => { ids.push(child.key); });
    if (ids.length === 0) return [];

    const txSnaps = await Promise.all(
        ids.map((id) => get(ref(db, `users/${uid}/transactions/${id}`)))
    );

    const list = [];
    txSnaps.forEach((s, i) => {
        if (!s.exists()) return;
        const tx = s.val();
        if (tx && tx.type === 'withdrawal') list.push({ id: ids[i], ...tx });
    });
    list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return list;
}

// ============================================================
// 🔐 WITHDRAWAL SETTINGS (cached in memory)
// ============================================================
const EMPTY_SETTINGS = () => ({ savedAddress: '', addressUpdatedAt: 0, passwordHash: '', passwordUpdatedAt: 0 });

async function getWithdrawalSettings(uid, force = false) {
    if (state.settings && !force) return state.settings;
    const snap = await get(ref(db, `users/${uid}/withdrawalSettings`));
    state.settings = snap.exists() ? (snap.val() || EMPTY_SETTINGS()) : EMPTY_SETTINGS();
    return state.settings;
}

async function saveWithdrawalAddress(uid, address) {
    const cleanAddress = String(address || '').trim();
    if (!BEP20_REGEX.test(cleanAddress)) throw new Error('Invalid BEP20 wallet address.');
    const now = Date.now();
    await withTimeout(update(ref(db), {
        [`users/${uid}/withdrawalSettings/savedAddress`]: cleanAddress,
        [`users/${uid}/withdrawalSettings/addressUpdatedAt`]: now
    }));
    if (!state.settings) state.settings = EMPTY_SETTINGS();
    state.settings.savedAddress = cleanAddress;
    state.settings.addressUpdatedAt = now;
    return true;
}

async function saveWithdrawalPasswordHash(uid, passwordHash) {
    const now = Date.now();
    await withTimeout(update(ref(db), {
        [`users/${uid}/withdrawalSettings/passwordHash`]: passwordHash,
        [`users/${uid}/withdrawalSettings/passwordUpdatedAt`]: now
    }));
    if (!state.settings) state.settings = EMPTY_SETTINGS();
    state.settings.passwordHash = passwordHash;
    state.settings.passwordUpdatedAt = now;
    return true;
}

async function clearPasswordAttempts(uid) {
    try {
        await remove(ref(db, `users/${uid}/withdrawalSettings/passwordAttempts`));
        if (state.settings) delete state.settings.passwordAttempts;
    } catch (e) { /* non-critical */ }
}

// ============================================================
// 🔐 VERIFY WITHDRAWAL PASSWORD (brute-force protected)
// ============================================================
async function registerFailedAttempt(uid) {
    const attemptsRef = ref(db, `users/${uid}/withdrawalSettings/passwordAttempts`);
    let locked = false;
    await runTransaction(attemptsRef, (cur) => {
        const c = cur || { count: 0, lockUntil: 0 };
        const next = (Number(c.count) || 0) + 1;
        if (next >= 5) {
            locked = true;
            return { count: 0, lockUntil: Date.now() + PASSWORD_LOCK_MS };
        }
        locked = false;
        return { count: next, lockUntil: 0 };
    });
    return locked;
}

async function verifyWithdrawalPasswordFromDB(uid, password) {
    if (!password || String(password).length < PASSWORD_MIN_LEN) {
        return { ok: false, error: `Password must be at least ${PASSWORD_MIN_LEN} characters.` };
    }

    const settings = await getWithdrawalSettings(uid, true);
    const attempts = settings.passwordAttempts || { count: 0, lockUntil: 0 };

    if (Date.now() < (attempts.lockUntil || 0)) {
        const mins = Math.max(1, Math.ceil((attempts.lockUntil - Date.now()) / 60000));
        return { ok: false, error: `Too many incorrect attempts. Try again in ${mins} minute${mins > 1 ? 's' : ''}.` };
    }

    const storedHash = String(settings.passwordHash || '').trim();
    if (!storedHash) return { ok: false, error: 'NO_PASSWORD_SET' };

    const inputHash = hashWithdrawalPassword(uid, String(password));
    if (inputHash !== storedHash) {
        let locked = false;
        try { locked = await registerFailedAttempt(uid); } catch (e) { console.warn('Attempt counter error:', e); }
        return {
            ok: false,
            error: locked
                ? 'Too many incorrect attempts. Try again in 10 minutes.'
                : 'Incorrect withdrawal password.'
        };
    }

    if (settings.passwordAttempts) await clearPasswordAttempts(uid);
    return { ok: true };
}

// ============================================================
// 🔐 ACCOUNT PASSWORD RE-AUTHENTICATION
// ============================================================
async function verifyAccountPassword(user, password) {
    if (!user) throw new Error('Session expired. Please login again.');
    if (!user.email) throw new Error('Your account does not have an email address for verification.');
    if (!password) throw new Error('Please enter your account password.');

    const credential = EmailAuthProvider.credential(user.email, password);
    try {
        await reauthenticateWithCredential(user, credential);
        return true;
    } catch (err) {
        console.error('Account re-auth failed:', err);
        if (
            err.code === 'auth/wrong-password' ||
            err.code === 'auth/invalid-credential' ||
            err.code === 'auth/invalid-login-credentials'
        ) throw new Error('Incorrect account password.');
        if (err.code === 'auth/too-many-requests') throw new Error('Too many failed attempts. Please try again later.');
        throw new Error('Account verification failed. Please try again.');
    }
}

// ============================================================
// 🔥 WITHDRAWAL ENGINE
// ============================================================
const slotPath = (uid, requestId) => `users/${uid}/withdrawalRequests/${requestId}`;
const lockPath = (uid) => `users/${uid}/activeWithdrawal`;

async function acquireWithdrawalLock(uid, requestId) {
    const res = await withTimeout(runTransaction(ref(db, lockPath(uid)), (cur) => {
        if (cur && cur.createdAt && Date.now() - cur.createdAt < LOCK_TTL) return; // abort
        return { requestId, createdAt: Date.now() };
    }));
    return res.committed;
}

async function releaseLock(uid) {
    try { await withTimeout(remove(ref(db, lockPath(uid))), 10000); }
    catch (e) { console.warn('Unable to remove withdrawal lock (auto-expires in 30 min)', e); }
}

// Returns: ok | insufficient | unknown (timeout) | error (not applied)
async function deductBalance(uid, walletType, amount) {
    const balRef = ref(db, `users/${uid}/${walletType}`);
    const amt = roundTo8(amount);
    let ok = false;
    try {
        const res = await withTimeout(runTransaction(balRef, (cur) => {
            ok = false;
            if (cur === null) return 0;
            const bal = roundTo8(cur);
            if (!(amt > 0) || !(bal >= amt)) return;
            ok = true;
            return roundTo8(bal - amt);
        }));
        if (res.committed && ok) {
            return { status: 'ok', newBalance: roundTo8(res.snapshot.val()) };
        }
        return { status: 'insufficient' };
    } catch (err) {
        if (err && err.code === 'TIMEOUT') return { status: 'unknown' };
        console.error('Deduct error:', err);
        return { status: 'error', error: err };
    }
}

function buildFinalizeUpdates(uid, p) {
    const ts = Number(p.createdAt) || Date.now();
    const amt = roundTo8(p.amount);
    const addr = String(p.address || '');
    const fee = (p.netAmount !== undefined && p.netAmount !== null)
        ? { requested: amt, feePercent: Number(p.feePercentage) || 0, fee: roundTo8(p.feeAmount), net: roundTo8(p.netAmount) }
        : calcFee(p.walletType, amt);
    const updates = {};

    const common = {
        withdrawalId: p.withdrawalId,
        requestId: p.requestId,
        // amount = full amount taken from the wallet (requested)
        amount: amt,
        requestedAmount: amt,
        feePercentage: fee.feePercent,
        feeAmount: fee.fee,
        netAmount: fee.net,
        amountToPay: fee.net,          // ← ADMIN PAYS THIS
        deductedAmount: amt,           // ← refunded in full if rejected
        deductedFromWallet: p.walletType,
        deducted: true,
        currency: p.currency,
        walletType: p.walletType,
        walletAddress: addr,
        status: 'pending',
        timestamp: ts
    };

    // 1) user's transaction record
    updates[`users/${uid}/transactions/${p.withdrawalId}`] = {
        type: 'withdrawal',
        ...common,
        date: new Date(ts).toDateString(),
        description: `Withdrawal of ${amt} ${p.currency} (fee ${fee.feePercent}% = ${fee.fee} ${p.currency}, you receive ${fee.net} ${p.currency}) to ${addr.substring(0, 15)}...`
    };

    // 1b) history index (small, key-ordered -> no Firebase index rule needed)
    updates[`users/${uid}/withdrawalIndex/${p.withdrawalId}`] = ts;

    // 2) admin panel record
    updates[`withdrawals/${p.adminKey}`] = {
        uid,
        ...common,
        wallet: addr
    };

    // 3) request slot -> terminal success state
    const sp = slotPath(uid, p.requestId);
    updates[`${sp}/status`] = 'admin_received';
    updates[`${sp}/withdrawalId`] = p.withdrawalId;
    updates[`${sp}/adminReceivedAt`] = Date.now();
    updates[`${sp}/adminWithdrawalKey`] = p.adminKey;
    updates[`${sp}/completedAt`] = Date.now();

    // 4) release lock atomically
    updates[lockPath(uid)] = null;
    return updates;
}

// Idempotent (fixed paths) -> safe to retry / replay
async function finalizeWithdrawal(uid, payload) {
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await withTimeout(update(ref(db), buildFinalizeUpdates(uid, payload)), 15000);
            return true;
        } catch (err) {
            lastErr = err;
            console.warn(`Finalize attempt ${attempt} failed:`, err);
            if (attempt < 3) await sleep(800 * attempt);
        }
    }
    throw lastErr || new Error('Finalize failed');
}

async function markSlotFailed(uid, requestId, reason) {
    const sp = slotPath(uid, requestId);
    try {
        await withTimeout(update(ref(db), {
            [`${sp}/status`]: 'failed',
            [`${sp}/reason`]: reason,
            [`${sp}/failedAt`]: Date.now(),
            [lockPath(uid)]: null
        }), 15000);
    } catch (e) {
        console.warn('Could not mark slot failed (lock auto-expires):', e);
    }
}

// ============================================================
// 🔥 RECONCILE (1 tiny read on a normal page load)
// ============================================================
async function reconcileActiveWithdrawal(uid) {
    const lockRef = ref(db, lockPath(uid));
    const lockSnap = await get(lockRef);
    if (!lockSnap.exists()) return;

    const lock = lockSnap.val();
    const requestId = lock && typeof lock === 'object' ? lock.requestId : null;
    const lockAge = Date.now() - Number((lock && lock.createdAt) || 0);

    if (!requestId) {
        if (lockAge >= RECONCILE_MIN_AGE) await remove(lockRef);
        return;
    }

    const slotSnap = await get(ref(db, slotPath(uid, requestId)));
    if (!slotSnap.exists()) {
        if (lockAge >= RECONCILE_MIN_AGE) await remove(lockRef);
        return;
    }

    const slot = slotSnap.val() || {};

    if (slot.status === 'admin_received' || slot.status === 'failed' || slot.status === 'completed') {
        await remove(lockRef);
        return;
    }
    if (slot.status !== 'processing') return;

    const age = Date.now() - Number(slot.createdAt || 0);
    if (age < RECONCILE_MIN_AGE) return;

    if (!slot.withdrawalId || !slot.adminKey) {
        if (age >= LOCK_TTL) await remove(lockRef);
        return;
    }

    let deducted = slot.deducted === true;
    if (!deducted) {
        const cur = await getBalance(uid, slot.walletType);
        const before = roundTo8(slot.balanceBefore);
        const after = roundTo8(before - roundTo8(slot.amount));

        if (cur === before) {
            await markSlotFailed(uid, requestId, 'Not deducted (recovered)');
            return;
        }
        if (cur === after) {
            deducted = true;
        } else {
            await update(ref(db), { [`${slotPath(uid, requestId)}/status`]: 'needs_review' });
            return;
        }
    }

    if (deducted) {
        await finalizeWithdrawal(uid, { ...slot, requestId });
        console.log('✅ Recovered interrupted withdrawal:', requestId);
    }
}

// ============================================================
// 🔥 RUN ONE WITHDRAWAL — on the SERVER (Cloud Function withdrawRequest)
// Returns { done:true } or { retry:true, error, needReauth, noPassword }
// (retry = keep the password box open and show the error)
// ============================================================
async function loginIsFresh() {
    try {
        const r = await auth.currentUser.getIdTokenResult();
        const t = Date.parse(r.authTime);
        return Number.isFinite(t) && Date.now() - t < FRESH_LOGIN_MS;
    } catch (e) { return false; }
}

function shortHash(h) { return h ? String(h).slice(0, 10) + '…' + String(h).slice(-6) : ''; }

async function runWithdrawal(user, { walletType, amount, address, cfg, saveAddr, pin, otp }) {
    const uid = user.uid;
    const key = `${walletType}|${amount}|${address}`;
    if (!currentAttempt || currentAttempt.key !== key) currentAttempt = { key, requestId: generateRequestId() };
    const requestId = currentAttempt.requestId;
    const fee = calcFee(walletType, amount);

    let r;
    try {
        r = (await httpsCallable(fns, 'withdrawRequest', { timeout: 130000 })({
            walletType, amount: roundTo8(amount), address, txPin: pin, otp, requestId,
            saveAddress: !!(addressChangeMode || saveAddr)
        })).data || {};
    } catch (err) {
        console.error('withdrawRequest error:', err);
        const code = String(err && err.code || '');
        if (code.includes('permission-denied')) {
            showToast('Your account has been banned. Please contact support.', 'error');
            return { done: true };
        }
        if (code.includes('aborted')) return { retry: true, error: 'Another request is still running. Please wait a few seconds and try again.' };
        if (code.includes('unauthenticated')) return { retry: true, error: 'Session expired. Please log in again.' };
        // network / timeout: the server may still have done it → same request ID next time (never twice)
        showToast('⚠️ Network issue — your request may already be processing. Refresh the page after a minute to check before trying again.', 'warning', 10000);
        return { done: true, unknown: true };
    }

    if (!r.ok) {
        if (r.needReauth) return { retry: true, needReauth: true, error: 'For your security, please also enter your account (login) password.' };
        if (r.noPin) return { noPin: true };
        if (r.wrongPin || r.pinLocked || r.needPin) return { retry: true, error: r.error };
        if (r.needOtp || r.wrongOtp) return { retry: true, otp: true, clearOtp: !!r.needOtp, error: r.error };
        if (r.closed) { showToast('🔒 ' + (r.error || 'This withdrawal is closed right now.'), 'error', 8000); return { done: true }; }
        if (/password|attempts|PIN/i.test(r.error || '')) return { retry: true, error: r.error };
        showToast('❌ ' + (r.error || 'Withdrawal could not be processed. Nothing was deducted.'), 'error', 7000);
        return { done: true };
    }

    // ---- Success ----
    currentAttempt = null;
    if (typeof r.newBalance === 'number') state.userData[walletType] = roundTo8(r.newBalance);
    if (addressChangeMode || saveAddr) savedAddress = address;
    addressChangeMode = false;
    savedAddress = savedAddress || address;

    const auto = r.autoPay || { status: 'admin' };
    const net = typeof r.net === 'number' ? r.net : fee.net;
    const status = auto.status === 'paid' ? 'approved' : auto.status === 'sent' ? 'processing' : 'pending';
    if (!r.already) {
        state.withdrawals.unshift({
            id: r.withdrawalId, type: 'withdrawal', withdrawalId: r.withdrawalId, requestId,
            amount: roundTo8(amount), requestedAmount: roundTo8(amount),
            feePercentage: r.feePercent ?? fee.feePercent, feeAmount: r.fee ?? fee.fee, netAmount: net,
            currency: cfg.currency, walletType, walletAddress: address, timestamp: Date.now(), status,
            ...(auto.txHash ? { payTxHash: auto.txHash } : {}), ...(auto.status === 'paid' || auto.status === 'sent' ? { paidVia: 'auto_pay' } : {})
        });
        state.withdrawals = state.withdrawals.slice(0, HISTORY_LIMIT);
    }

    if (r.already) showToast('✅ This withdrawal was already submitted. Nothing was deducted twice.', 'success', 7000);
    else if (auto.status === 'paid') showToast(`✅ Withdrawal approved! ${fmtAmt(net, cfg)} ${cfg.currency} has been sent to your wallet.`, 'success', 10000);
    else if (auto.status === 'sent') showToast(`✅ Withdrawal approved! ${fmtAmt(net, cfg)} ${cfg.currency} is on the way to your wallet.`, 'success', 10000);
    else showToast(`✅ Withdrawal request submitted! You will receive ${fmtAmt(net, cfg)} ${cfg.currency} after the ${fee.feePercent}% fee, anytime within 2 to 24 hours.`, 'success', 9000);
    refreshUI();
    return { done: true };
}

// ============================================================
// 🔥 RENDER WITHDRAWAL UI
// ============================================================
function walletLabelOf(w) {
    const cfg = WITHDRAW_CONFIG[w.walletType];
    if (cfg) return cfg.label;
    return String(w.currency || '').toUpperCase() === 'RND' ? 'RND Wallet' : 'Referral Wallet';
}

function buildHistoryHtml(withdrawals) {
    if (!withdrawals.length) {
        return `<div class="empty-state"><i class="bi bi-inbox"></i><p>No withdrawal requests yet.</p></div>`;
    }
    return `<div class="wd-history">` + withdrawals.map((w) => {
        const status = String(w.status || 'pending').toLowerCase();
        let statusHtml;
        if (status === 'approved' || status === 'completed' || status === 'paid') statusHtml = '<span class="st st-ok"><i class="bi bi-check-circle-fill"></i>Approved</span>';
        else if (status === 'processing') statusHtml = '<span class="st st-wait"><i class="bi bi-clock"></i>Processing</span>';
        else if (status === 'rejected') statusHtml = '<span class="st st-bad"><i class="bi bi-x-circle-fill"></i>Rejected' + (w.refunded ? ' · Refunded' : '') + '</span>';
        else statusHtml = '<span class="st st-wait"><i class="bi bi-clock"></i>Pending</span>';

        const cfg = WITHDRAW_CONFIG[w.walletType];
        const currency = escapeHtml(w.currency || (cfg ? cfg.currency : 'RND'));
        const requested = Number(w.requestedAmount ?? w.amount) || 0;
        const hasFee = w.netAmount !== undefined && w.netAmount !== null;
        const net = hasFee ? Number(w.netAmount) : requested;
        const dateStr = w.timestamp ? new Date(w.timestamp).toLocaleString('en-IN') : 'N/A';
        const addr = w.walletAddress ? escapeHtml(String(w.walletAddress)) : '';

        return `
          <div class="wd-item">
            <div class="wd-main">
              <div class="wd-amount">${escapeHtml(fmtAmt(requested, cfg))} ${currency}</div>
              <div class="wd-meta">${escapeHtml(walletLabelOf(w))} • ${escapeHtml(dateStr)}</div>
              ${hasFee ? `<div class="wd-fee">Fee ${escapeHtml(String(w.feePercentage))}% (${escapeHtml(fmtAmt(w.feeAmount, cfg))}) • <b>Receive ${escapeHtml(fmtAmt(net, cfg))} ${currency}</b></div>` : ''}
              ${addr ? `<div class="wd-addr" title="${addr}">${addr}</div>` : ''}
              ${w.payTxHash ? `<a class="wd-tx" href="${BSCSCAN_TX + encodeURIComponent(String(w.payTxHash))}" target="_blank" rel="noopener"><i class="bi bi-box-arrow-up-right"></i> View on BscScan</a>` : ''}
            </div>
            <div class="wd-status">${statusHtml}</div>
          </div>`;
    }).join('') + `</div>`
    + (withdrawals.length >= HISTORY_LIMIT ? `<div class="history-note">Showing your latest ${HISTORY_LIMIT} withdrawals.</div>` : '');
}

// ============================================================
// 🔥 RENDER WITHDRAWAL UI
// ============================================================
function renderWithdrawalUI() {
    const container = document.getElementById('withdrawalContent');
    if (!container) return;

    const userData = state.userData || {};
    const sel = WITHDRAW_CONFIG[state.selectedWallet] ? state.selectedWallet : 'rndWallet';
    state.selectedWallet = sel;
    const selCfg = WITHDRAW_CONFIG[sel];
    const bal = (w) => Number(userData[w]) || 0;

    container.innerHTML = `
      <section class="wd-wallets" aria-label="Wallet balances">
        ${WALLET_ORDER.map((w) => {
            const c = WITHDRAW_CONFIG[w];
            return `
            <div class="wd-wallet ${c.css}">
              <div class="wi"><i class="bi ${c.icon}"></i></div>
              <div>
                <div class="wl">${c.label}</div>
                <div class="wv" id="bal_${w}">${escapeHtml(fmtAmt(bal(w), c))} <small>${c.currency}</small></div>
                <div class="wr">Min ${c.min} ${c.currency} • Fee ${c.feePercent}%</div>
              </div>
            </div>`;
        }).join('')}
        <div class="wd-wallet locked">
          <div class="wi"><i class="bi bi-lock"></i></div>
          <div>
            <div class="wl">Not withdrawable</div>
            <div class="wv" style="font-size:.95rem">Deposit ${escapeHtml(fmtAmt(bal('depositWallet'), { decimals: 2 }))} USDT</div>
            <div class="wr">Locked ${escapeHtml(fmtAmt(bal('lockedRND'), { decimals: 2 }))} RND</div>
          </div>
        </div>
      </section>

      <section class="section wd-layout">
        <div class="card-glass">
          <div class="section-head"><h2><i class="bi bi-arrow-up-circle"></i>Request Withdrawal</h2><span class="secure-pill"><i class="bi bi-shield-check"></i>PIN + e-mail code</span></div>

          <label class="form-label">1. Withdraw from</label>
          <div class="wd-options" role="radiogroup" aria-label="Select wallet">
            ${WALLET_ORDER.map((w) => {
                const c = WITHDRAW_CONFIG[w];
                const closed = wdSettings.enabled[w] === false;
                return `
                <div class="wd-option ${c.css} ${sel === w ? 'selected' : ''} ${closed ? 'closed' : ''}" data-wallet="${w}" role="radio" tabindex="0" aria-checked="${sel === w}">
                  <div class="o-top"><i class="bi ${c.icon}"></i><span class="o-fee">${closed ? 'Closed' : c.feePercent + '% fee'}</span></div>
                  <div class="o-label">${c.label}</div>
                  <div class="o-bal">${escapeHtml(fmtAmt(bal(w), c))} ${c.currency}</div>
                  <div class="o-min">Min ${c.min} ${c.currency}</div>
                </div>`;
            }).join('')}
          </div>

          <form id="withdrawForm" autocomplete="off" novalidate>
            <input type="hidden" id="selectedWallet" value="${sel}">
            <input type="hidden" id="selectedWalletDisplay" value="${escapeHtml(selCfg.display)}">

            <label class="form-label" for="withAmount" style="margin-top:18px">2. Amount <span class="required">*</span></label>
            <div class="amount-wrap">
              <input type="number" id="withAmount" class="form-control-custom amount-input"
                     placeholder="0.00" min="0" step="any" inputmode="decimal" required>
              <span class="amount-cur" id="amountCur">${selCfg.currency}</span>
              <button type="button" class="max-btn" id="maxAmountBtn">MAX</button>
            </div>
            <div class="available-line"><span>Available</span><strong id="availableBalance">${escapeHtml(fmtAmt(bal(sel), selCfg))} ${selCfg.currency}</strong></div>
            <div class="form-hint" id="minAmountHint">Minimum: ${selCfg.min} ${selCfg.currency} (BEP20) for ${selCfg.label}</div>
            <div class="field-error" id="amountError" role="alert"></div>

            <label class="form-label" style="margin-top:18px">3. Wallet Address (BEP20) <span class="required">*</span></label>
            <div id="savedAddressBox"></div>
            <div id="addressInputBox" style="display:none;">
              <input type="text" id="withAddr" class="form-control-custom" placeholder="0x..." autocomplete="off" spellcheck="false" maxlength="42">
              <small class="form-hint">Enter your BEP20 wallet address (must start with 0x)</small>
              <div id="saveAddressOption" class="save-addr" style="display:none;">
                <label><input type="checkbox" id="saveWithdrawalAddress">
                  <span><strong>Save this wallet address</strong><br><small>You won't need to enter it again next time.</small></span>
                </label>
              </div>
            </div>

            <button type="submit" class="btn-primary-custom wd-submit" id="withdrawBtn">
              <i class="bi bi-arrow-up-circle"></i> <span>Submit Withdrawal</span>
            </button>
          </form>
        </div>

        <div class="card-glass wd-summary-card">
          <div class="section-head"><h2><i class="bi bi-receipt-cutoff"></i>Summary</h2></div>
          <div id="closedNote"></div>
          <div id="feePreview"></div>
          <ul class="wd-rules">
            <li><i class="bi bi-check2-circle"></i><span>The full requested amount is deducted from your wallet. The fee is taken from it and you receive the rest.</span></li>
            <li><i class="bi bi-check2-circle"></i><span>You will receive your withdrawal anytime within 2 to 24 hours.</span></li>
            <li><i class="bi bi-check2-circle"></i><span>If a request is rejected, the full amount is returned to the same wallet.</span></li>
            <li><i class="bi bi-check2-circle"></i><span>Deposit Wallet and locked RND cannot be withdrawn.</span></li>
          </ul>
        </div>
      </section>

      <section class="section card-glass">
        <div class="section-head"><h2><i class="bi bi-clock-history"></i>Withdrawal History</h2><a href="transactions.html">All transactions</a></div>
        <div id="historyBody">${buildHistoryHtml(state.withdrawals || [])}</div>
      </section>
    `;
    updateFeePreview();
}

// Live "You will receive" box
function feeRowsHtml(walletType, amount) {
    const cfg = WITHDRAW_CONFIG[walletType];
    const f = calcFee(walletType, amount);
    const has = f.requested > 0;
    const cur = cfg.currency;
    return `
      <div class="fee-rows">
        <div class="fee-row"><span>Wallet</span><b>${cfg.label}</b></div>
        <div class="fee-row"><span>Requested</span><b>${has ? escapeHtml(fmtAmt(f.requested, cfg)) + ' ' + cur : '—'}</b></div>
        <div class="fee-row fee"><span>Withdrawal fee (${cfg.feePercent}%)</span><b>${has ? '− ' + escapeHtml(fmtAmt(f.fee, cfg)) + ' ' + cur : '—'}</b></div>
        <div class="fee-row total"><span>You will receive</span><b>${has ? escapeHtml(fmtAmt(f.net, cfg)) + ' ' + cur : '—'}</b></div>
      </div>`;
}

function readAmountState() {
    const walletType = document.getElementById('selectedWallet')?.value || state.selectedWallet;
    const cfg = WITHDRAW_CONFIG[walletType];
    const raw = String(document.getElementById('withAmount')?.value || '').trim();
    const bal = roundTo8(state.userData?.[walletType] || 0);
    let error = '';
    let amount = 0;
    if (raw !== '') {
        amount = Number(raw);
        const decRe = new RegExp(`^\\d+(\\.\\d{1,${cfg.decimals}})?$`);
        if (!Number.isFinite(amount) || amount <= 0) error = 'Please enter a valid amount greater than 0.';
        else if (!decRe.test(raw)) error = `Maximum ${cfg.decimals} decimal places for ${cfg.currency}.`;
        else if (amount < cfg.min) error = `Minimum withdrawal for ${cfg.label} is ${cfg.min} ${cfg.currency}.`;
        else if (amount > bal + 1e-9) error = `Insufficient balance. Available: ${fmtAmt(bal, cfg)} ${cfg.currency}.`;
    }
    return { walletType, cfg, raw, amount, error, bal };
}

function updateFeePreview() {
    const s = readAmountState();
    const box = document.getElementById('feePreview');
    if (box) box.innerHTML = feeRowsHtml(s.walletType, s.error ? 0 : s.amount);
    const err = document.getElementById('amountError');
    if (err) { err.textContent = s.error; err.classList.toggle('show', !!s.error); }
    // Admin closed this wallet? (settings/withdrawal)
    const closed = wdSettings.enabled[s.walletType] === false;
    const note = document.getElementById('closedNote');
    if (note) note.innerHTML = closed
        ? `<div class="wd-closed"><i class="bi bi-lock-fill"></i><span>${escapeHtml(wdSettings.closedMessage || (s.walletType === 'rndWallet'
            ? 'RND withdrawal is closed right now. You can swap RND to USDT and withdraw USDT.'
            : 'This withdrawal is closed right now. Please try again later.'))}${s.walletType === 'rndWallet' ? ' <a href="swap.html">Go to Swap →</a>' : ''}</span></div>`
        : '';
    const btn = document.getElementById('withdrawBtn');
    if (btn && !isSubmitting) btn.disabled = closed;
}

async function loadWithdrawSettings() {
    try {
        const snap = await withTimeout(get(ref(db, 'settings/withdrawal')), 10000);
        const v = snap.exists() ? (snap.val() || {}) : {};
        const en = (v.enabled && typeof v.enabled === 'object') ? v.enabled : {};
        const n = (x, d) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : d);
        wdSettings = {
            autoPay: v.autoPay === true,
            limitUSDT: n(v.autoLimitUSDT, 50), limitRND: n(v.autoLimitRND, 50),
            enabled: { rndWallet: en.rndWallet !== false, referralWallet: en.referralWallet !== false, swapWallet: en.swapWallet !== false },
            closedMessage: typeof v.closedMessage === 'string' ? v.closedMessage : ''
        };
    } catch (e) { console.warn('Withdrawal settings not loaded (server still checks):', e); }
}

// ============================================================
// 🔥 WALLET OPTION SWITCHER + MAX BUTTON
// ============================================================
function attachOptionHandlers() {
    const options = Array.from(document.querySelectorAll('.wd-option'));

    function selectOption(walletType) {
        const cfg = WITHDRAW_CONFIG[walletType];
        if (!cfg) return;
        state.selectedWallet = walletType;
        options.forEach((el) => {
            const isSel = el.dataset.wallet === walletType;
            el.classList.toggle('selected', isSel);
            el.setAttribute('aria-checked', String(isSel));
        });
        document.getElementById('selectedWalletDisplay').value = cfg.display;
        document.getElementById('selectedWallet').value = walletType;
        document.getElementById('minAmountHint').textContent = `Minimum: ${cfg.min} ${cfg.currency} (BEP20) for ${cfg.label}`;
        document.getElementById('amountCur').textContent = cfg.currency;
        const bal = Number(state.userData?.[walletType]) || 0;
        const avail = document.getElementById('availableBalance');
        if (avail) avail.textContent = `${fmtAmt(bal, cfg)} ${cfg.currency}`;
        const input = document.getElementById('withAmount');
        if (input) input.value = '';
        updateFeePreview();
    }

    options.forEach((el) => {
        el.addEventListener('click', () => selectOption(el.dataset.wallet));
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectOption(el.dataset.wallet); }
        });
    });

    document.getElementById('withAmount')?.addEventListener('input', updateFeePreview);

    const maxBtn = document.getElementById('maxAmountBtn');
    if (maxBtn) {
        maxBtn.addEventListener('click', () => {
            const walletType = document.getElementById('selectedWallet').value;
            const cfg = WITHDRAW_CONFIG[walletType];
            const bal = roundTo8(state.userData?.[walletType] || 0);
            const f = Math.pow(10, cfg.decimals);
            const floored = Math.floor(bal * f + 1e-9) / f;
            const input = document.getElementById('withAmount');
            if (input) { input.value = floored > 0 ? floored.toFixed(cfg.decimals) : ''; input.focus(); }
            updateFeePreview();
        });
    }
}

// ============================================================
// 🪟 TINY MODAL HELPER (replaces Bootstrap JS, same API used below)
// ============================================================
const bootstrap = {
    Modal: {
        getOrCreateInstance(el) {
            if (el._rndModal) return el._rndModal;
            const inst = {
                show() {
                    el.classList.add('open');
                    el.setAttribute('aria-hidden', 'false');
                    document.body.style.overflow = 'hidden';
                },
                hide() {
                    if (!el.classList.contains('open')) return;
                    el.classList.remove('open');
                    el.setAttribute('aria-hidden', 'true');
                    document.body.style.overflow = '';
                    el.dispatchEvent(new Event('hidden.bs.modal'));
                }
            };
            el.querySelectorAll('[data-bs-dismiss="modal"]').forEach((b) => b.addEventListener('click', () => inst.hide()));
            el.addEventListener('keydown', (e) => { if (e.key === 'Escape') inst.hide(); });
            el._rndModal = inst;
            return inst;
        }
    }
};

// ============================================================
// 🔐 WITHDRAWAL PASSWORD MODAL (set / verify)
// ============================================================
function openWithdrawPasswordModal(uid, { mode, onSuccess, onCancel, needAccount }) {
    const modalEl = document.getElementById('withdrawPasswordModal');
    if (!modalEl) {
        showToast('Password UI unavailable.', 'error');
        if (typeof onCancel === 'function') onCancel();
        return;
    }

    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    const titleEl = document.getElementById('wdPwdModalTitle');
    const infoEl = document.getElementById('wdPwdInfo');
    const inputEl = document.getElementById('withdrawPasswordInput');
    const confirmWrap = document.getElementById('wdPwdConfirmWrap');
    const confirmEl = document.getElementById('withdrawPasswordConfirm');
    const errEl = document.getElementById('withdrawPasswordError');
    const confirmBtn = document.getElementById('confirmWithdrawPasswordBtn');
    const btnText = document.getElementById('wdPwdBtnText');
    const forgotBtn = document.getElementById('forgotWithdrawPasswordBtn');

    inputEl.value = '';
    confirmEl.value = '';
    const acctWrap = document.getElementById('wdAcctWrap');
    const acctEl = document.getElementById('withdrawAccountPassword');
    if (acctEl) { acctEl.value = ''; acctEl.type = 'password'; }
    let askAccount = mode !== 'set' && !!needAccount;
    const showAccount = (on) => { askAccount = on; if (acctWrap) acctWrap.style.display = on ? 'block' : 'none'; };
    showAccount(askAccount);
    errEl.style.display = 'none';
    errEl.textContent = '';
    const summaryEl = document.getElementById('wdPwdSummary');
    if (summaryEl) {
        summaryEl.innerHTML = pendingSummaryHtml || '';
        summaryEl.style.display = pendingSummaryHtml && mode !== 'set' ? 'block' : 'none';
    }
    [inputEl, confirmEl].forEach((el) => { if (el) el.type = 'password'; });
    document.querySelectorAll('#withdrawPasswordModal .pwd-eye-btn i').forEach((ic) => {
        ic.className = 'bi bi-eye';
    });

    let handedOff = false;
    const onHidden = () => {
        modalEl.removeEventListener('hidden.bs.modal', onHidden);
        if (!handedOff && typeof onCancel === 'function') onCancel();
    };
    modalEl.addEventListener('hidden.bs.modal', onHidden);

    if (mode === 'set') {
        titleEl.innerHTML = `<i class="bi bi-shield-lock-fill" style="color:var(--primary);"></i> Set Withdrawal Password`;
        infoEl.innerHTML = `Set a <strong style="color:#2ecc71;">strong withdrawal password</strong> (min 6 characters). You will need it for every withdrawal and to change your saved address.`;
        btnText.textContent = 'Set Password';
        forgotBtn.style.display = 'none';
        confirmWrap.style.display = 'block';
    } else {
        titleEl.innerHTML = `<i class="bi bi-shield-lock-fill" style="color:var(--primary);"></i> Withdrawal Password`;
        infoEl.innerHTML = `Enter your <strong style="color:#2ecc71;">withdrawal password</strong> to continue.`;
        btnText.textContent = 'Verify';
        forgotBtn.style.display = 'inline-block';
        confirmWrap.style.display = 'none';
    }

    const submitOnEnter = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
    };
    inputEl.onkeydown = submitOnEnter;
    confirmEl.onkeydown = submitOnEnter;
    if (acctEl) acctEl.onkeydown = submitOnEnter;

    confirmBtn.onclick = async () => {
        const pwd = String(inputEl.value || '');
        const confirmPwd = String(confirmEl.value || '');

        if (!pwd || pwd.length < PASSWORD_MIN_LEN) {
            errEl.textContent = `Password must be at least ${PASSWORD_MIN_LEN} characters.`;
            errEl.style.display = 'block';
            return;
        }

        if (mode === 'set' && pwd !== confirmPwd) {
            errEl.textContent = 'Password and confirm password do not match.';
            errEl.style.display = 'block';
            return;
        }

        confirmBtn.disabled = true;
        const origHTML = confirmBtn.innerHTML;
        confirmBtn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>Please wait...`;
        errEl.style.display = 'none';

        try {
            if (mode === 'set') {
                const fresh = await getWithdrawalSettings(uid, true);
                if (fresh.passwordHash && String(fresh.passwordHash).trim()) {
                    errEl.textContent = 'A withdrawal password is already set. Close this window and click "Submit Withdrawal" again to verify it.';
                    errEl.style.display = 'block';
                    return;
                }
                await saveWithdrawalPasswordHash(uid, hashWithdrawalPassword(uid, pwd));
                showToast('✅ Withdrawal password set successfully. Now click "Submit Withdrawal" again to proceed.', 'success', 7000);
                modal.hide();
                return;
            }

            // Fresh login needed by the server → confirm the ACCOUNT password first
            if (askAccount) {
                const acct = String(acctEl?.value || '');
                if (!acct) { errEl.textContent = 'Please enter your account (login) password.'; errEl.style.display = 'block'; return; }
                await verifyAccountPassword(auth.currentUser, acct);
                await auth.currentUser.getIdToken(true);
                showAccount(false);
            }

            // The SERVER checks the withdrawal password and does the withdrawal
            confirmBtn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>Processing...`;
            const res = (await onSuccess(pwd)) || { done: true };
            if (res.retry) {
                if (res.noPassword) {
                    errEl.textContent = res.error;
                    errEl.style.display = 'block';
                    handedOff = true;
                    setTimeout(() => {
                        modal.hide();
                        setTimeout(() => openWithdrawPasswordModal(uid, { mode: 'set', onSuccess, onCancel }), 350);
                    }, 900);
                    return;
                }
                if (res.needReauth) showAccount(true);
                errEl.textContent = res.error || 'Please try again.';
                errEl.style.display = 'block';
                if (res.needReauth) setTimeout(() => acctEl?.focus(), 50);
                return;
            }

            handedOff = true;
            modal.hide();
            if (typeof onCancel === 'function') onCancel();

        } catch (err) {
            console.error('Withdrawal password error:', err);
            errEl.textContent = err.message || 'Something went wrong. Please try again.';
            errEl.style.display = 'block';
        } finally {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = origHTML;
        }
    };

    forgotBtn.onclick = () => {
        handedOff = true;
        modal.hide();
        // after the reset (account password just confirmed) → back to this box to enter the NEW password
        setTimeout(() => openForgotPasswordModal(uid, {
            onSuccess: () => openWithdrawPasswordModal(uid, { mode: 'verify', onSuccess, onCancel, needAccount: false }),
            onCancel
        }), 350);
    };

    modal.show();
    setTimeout(() => (askAccount && acctEl ? acctEl : inputEl).focus(), 300);
}

// ============================================================
// 🔐 FORGOT PASSWORD MODAL
// ============================================================
function openForgotPasswordModal(uid, { onSuccess, onCancel }) {
    const modalEl = document.getElementById('forgotPasswordModal');
    if (!modalEl) {
        showToast('Forgot-password UI unavailable.', 'error');
        if (typeof onCancel === 'function') onCancel();
        return;
    }

    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    const accEl = document.getElementById('fpAccountPassword');
    const newEl = document.getElementById('fpNewPassword');
    const confEl = document.getElementById('fpConfirmPassword');
    const errEl = document.getElementById('fpError');
    const btn = document.getElementById('confirmForgotPasswordBtn');

    accEl.value = '';
    newEl.value = '';
    confEl.value = '';
    errEl.style.display = 'none';
    errEl.textContent = '';

    [accEl, newEl, confEl].forEach((el) => { if (el) el.type = 'password'; });
    document.querySelectorAll('#forgotPasswordModal .pwd-eye-btn i').forEach((ic) => {
        ic.className = 'bi bi-eye';
    });

    let handedOff = false;
    const onHidden = () => {
        modalEl.removeEventListener('hidden.bs.modal', onHidden);
        if (!handedOff && typeof onCancel === 'function') onCancel();
    };
    modalEl.addEventListener('hidden.bs.modal', onHidden);

    const submitOnEnter = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); btn.click(); }
    };
    accEl.onkeydown = submitOnEnter;
    newEl.onkeydown = submitOnEnter;
    confEl.onkeydown = submitOnEnter;

    btn.onclick = async () => {
        const accountPwd = String(accEl.value || '');
        const newPwd = String(newEl.value || '');
        const confPwd = String(confEl.value || '');

        if (!accountPwd) {
            errEl.textContent = 'Please enter your account password.';
            errEl.style.display = 'block';
            return;
        }
        if (!newPwd || newPwd.length < PASSWORD_MIN_LEN) {
            errEl.textContent = `New withdrawal password must be at least ${PASSWORD_MIN_LEN} characters.`;
            errEl.style.display = 'block';
            return;
        }
        if (newPwd !== confPwd) {
            errEl.textContent = 'New password and confirm password do not match.';
            errEl.style.display = 'block';
            return;
        }
        if (newPwd === accountPwd) {
            errEl.textContent = 'Withdrawal password should be different from your account password.';
            errEl.style.display = 'block';
            return;
        }

        btn.disabled = true;
        const origHTML = btn.innerHTML;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>Please wait...`;
        errEl.style.display = 'none';

        try {
            await verifyAccountPassword(auth.currentUser, accountPwd);

            await saveWithdrawalPasswordHash(uid, hashWithdrawalPassword(uid, newPwd));
            await clearPasswordAttempts(uid);

            showToast('✅ Withdrawal password reset successfully. Now enter your NEW withdrawal password.', 'success', 7000);
            handedOff = true;
            modal.hide();

            if (typeof onSuccess === 'function') {
                setTimeout(() => onSuccess(), 400);
            }
        } catch (err) {
            console.error('Forgot password error:', err);
            errEl.textContent = err.message || 'Something went wrong. Please try again.';
            errEl.style.display = 'block';
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHTML;
        }
    };

    modal.show();
    setTimeout(() => accEl.focus(), 300);
}

// ============================================================
// 💳 SAVED ADDRESS UI
// ============================================================
function initializeWithdrawalAddressUI() {
    const uid = state.user && state.user.uid;
    const savedAddressBox = document.getElementById('savedAddressBox');
    const addressInputBox = document.getElementById('addressInputBox');
    if (!uid || !savedAddressBox || !addressInputBox) return;

    savedAddress = String((state.settings && state.settings.savedAddress) || '').trim();
    addressChangeMode = false;

    const existingRow = document.getElementById('changeAddressActionRow');
    if (existingRow) existingRow.remove();

    if (!savedAddress) {
        savedAddressBox.style.display = 'block';
        savedAddressBox.innerHTML = `
            <div style="border:1px dashed rgba(96,165,250,.35);
                        background:rgba(96,165,250,.04);
                        border-radius:12px; padding:14px;">
                <div style="display:flex; align-items:center; gap:10px; margin-bottom:8px;">
                    <i class="bi bi-wallet2" style="font-size:1.2rem;color:#60a5fa;"></i>
                    <strong style="color:#fff; font-size:.88rem;">Add your BEP20 wallet address</strong>
                </div>
                <div style="font-size:.78rem; color:var(--text-secondary); margin-bottom:12px;">
                    You can save this address for future withdrawals.
                </div>
                <button type="button" class="btn-outline-custom" id="enterAddressBtn"
                        style="width:auto; padding:10px 18px; font-size:.82rem;">
                    <i class="bi bi-plus-circle"></i> Add Wallet Address
                </button>
            </div>
        `;

        addressInputBox.style.display = 'none';

        document.getElementById('enterAddressBtn')?.addEventListener('click', () => {
            addressInputBox.style.display = 'block';
            savedAddressBox.style.display = 'none';
            const saveOpt = document.getElementById('saveAddressOption');
            if (saveOpt) saveOpt.style.display = 'block';
            document.getElementById('withAddr')?.focus();
        });
        return;
    }

    const shortAddress = `${savedAddress.substring(0, 10)}...${savedAddress.slice(-8)}`;

    savedAddressBox.style.display = 'block';
    savedAddressBox.innerHTML = `
        <div style="border:1px solid rgba(46,204,113,.30);
                    background:rgba(46,204,113,.06);
                    border-radius:12px; padding:14px;">
            <div style="display:flex; justify-content:space-between;
                        align-items:center; gap:10px; flex-wrap:wrap;">
                <div style="min-width:0; flex:1;">
                    <div style="color:#2ecc71; font-size:.78rem;
                                font-weight:700; margin-bottom:5px;">
                        <i class="bi bi-shield-check"></i> SAVED BEP20 ADDRESS
                    </div>
                    <div style="font-family:'Courier New',monospace;
                                font-size:.82rem; color:#e2e8f0;
                                word-break:break-all;" title="${escapeHtml(savedAddress)}">
                        ${escapeHtml(shortAddress)}
                    </div>
                </div>
                <button type="button" class="btn-outline-custom"
                        id="changeAddressBtn"
                        style="width:auto; padding:8px 14px; font-size:.78rem; white-space:nowrap;">
                    <i class="bi bi-pencil"></i> Change
                </button>
            </div>
        </div>
    `;

    addressInputBox.style.display = 'none';

    document.getElementById('changeAddressBtn')?.addEventListener('click', async () => {
        // v11: the server checks the 8-digit Security PIN first
        const ok = await pinKit.checkPin({ title: 'Change Saved Address', summaryHtml: 'Enter your Security PIN to change your saved withdrawal address.' });
        if (ok) showChangeAddressUI(savedAddress);
    });
}

// ============================================================
// 🔄 CHANGE SAVED ADDRESS UI
// ============================================================
function showChangeAddressUI(oldAddress) {
    const savedAddressBox = document.getElementById('savedAddressBox');
    const addressInputBox = document.getElementById('addressInputBox');
    const addressInput = document.getElementById('withAddr');
    const saveOpt = document.getElementById('saveAddressOption');

    if (!savedAddressBox || !addressInputBox || !addressInput) return;

    savedAddressBox.style.display = 'block';
    savedAddressBox.innerHTML = `
        <div style="border:1px solid rgba(251,191,36,.30);
                    background:rgba(251,191,36,.06);
                    border-radius:12px; padding:14px;">
            <div style="color:#fbbf24; font-weight:700; font-size:.85rem; margin-bottom:6px;">
                <i class="bi bi-exclamation-triangle"></i> Change Wallet Address
            </div>
            <div style="font-size:.78rem; color:var(--text-secondary);">
                Enter your new BEP20 address below and click <strong>Save Address</strong>.
            </div>
        </div>
    `;

    addressInputBox.style.display = 'block';
    addressInput.value = '';
    addressInput.focus();

    if (saveOpt) saveOpt.style.display = 'none';

    let actionRow = document.getElementById('changeAddressActionRow');
    if (!actionRow) {
        actionRow = document.createElement('div');
        actionRow.id = 'changeAddressActionRow';
        actionRow.style.display = 'flex';
        actionRow.style.gap = '8px';
        actionRow.style.marginTop = '10px';
        actionRow.innerHTML = `
            <button type="button" class="btn-primary-custom" id="saveNewAddressBtn"
                    style="flex:1; padding:10px 16px; font-size:.85rem;">
                <i class="bi bi-check-circle"></i> Save Address
            </button>
            <button type="button" class="btn-outline-custom" id="cancelChangeAddressBtn"
                    style="flex:1; padding:10px 16px; font-size:.85rem;">
                <i class="bi bi-x-circle"></i> Cancel
            </button>
        `;
        addressInputBox.appendChild(actionRow);
    } else {
        actionRow.style.display = 'flex';
    }

    document.getElementById('cancelChangeAddressBtn').onclick = () => {
        addressInput.value = '';
        addressChangeMode = false;
        initializeWithdrawalAddressUI();
    };

    document.getElementById('saveNewAddressBtn').onclick = async () => {
        const newAddr = String(addressInput.value || '').trim();

        if (!BEP20_REGEX.test(newAddr)) {
            showToast('❌ Please enter a valid BEP20 wallet address (0x + 40 hex chars).', 'error');
            return;
        }
        if (newAddr.toLowerCase() === String(oldAddress || '').toLowerCase()) {
            showToast('⚠️ This is already your saved address.', 'warning');
            return;
        }

        const btn = document.getElementById('saveNewAddressBtn');
        btn.disabled = true;
        const orig = btn.innerHTML;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2"></span>Saving...`;

        try {
            const uid = state.user && state.user.uid;
            if (!uid) throw new Error('Session issue. Please refresh the page.');

            await saveWithdrawalAddress(uid, newAddr);
            addressChangeMode = false;
            showToast('✅ Wallet address updated successfully.', 'success');
            initializeWithdrawalAddressUI();
        } catch (err) {
            console.error('Save address error:', err);
            showToast('❌ ' + (err.message || 'Could not save address. Please try again.'), 'error');
            btn.disabled = false;
            btn.innerHTML = orig;
        }
    };

    addressChangeMode = true;
}

// ============================================================
// 🔥 WITHDRAW FORM HANDLER
// ============================================================
function attachWithdrawHandler(user) {
    const form = document.getElementById('withdrawForm');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (isSubmitting) {
            showToast('⏳ Please wait, your request is already being processed...', 'warning');
            return;
        }

        const walletType = document.getElementById('selectedWallet').value;
        const amountString = String(document.getElementById('withAmount').value || '').trim();

        const cfg = WITHDRAW_CONFIG[walletType];
        if (!cfg) {
            showToast('❌ Invalid wallet selected.', 'error');
            return;
        }
        if (wdSettings.enabled[walletType] === false) {
            showToast('🔒 ' + (wdSettings.closedMessage || `${cfg.label} withdrawal is closed right now.`), 'error', 7000);
            return;
        }

        const amtState = readAmountState();
        if (!amountString) {
            showToast('❌ Please enter the amount.', 'error');
            return;
        }
        if (amtState.error) {
            showToast('❌ ' + amtState.error, 'error');
            return;
        }
        const amount = Number(amountString);
        const feeInfo = calcFee(walletType, amount);
        if (!(feeInfo.net > 0)) {
            showToast('❌ Amount is too small after the fee.', 'error');
            return;
        }

        let address = '';
        if (savedAddress && !addressChangeMode) {
            address = savedAddress;
        } else {
            const inputEl = document.getElementById('withAddr');
            address = inputEl ? inputEl.value.trim() : '';
        }

        if (!BEP20_REGEX.test(address)) {
            showToast('❌ Please enter a valid BEP20 wallet address.', 'error');
            return;
        }

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            showToast('📡 You are offline. Please check your internet connection and try again.', 'error');
            return;
        }

        const saveAddr = !!document.getElementById('saveWithdrawalAddress')?.checked;
        pendingSummaryHtml = feeRowsHtml(walletType, amount) +
            `<div class="fee-addr">To: <span>${escapeHtml(address)}</span></div>`;

        isSubmitting = true;
        setBusy(true);

        let settings;
        try {
            const [freshBalance, lockSnap] = await Promise.all([
                withTimeout(getBalance(user.uid, walletType)),
                withTimeout(get(ref(db, lockPath(user.uid))))
            ]);

            const lock = lockSnap.exists() ? lockSnap.val() : null;
            if (lock && lock.createdAt && Date.now() - lock.createdAt < LOCK_TTL) {
                showToast('Withdrawal already processing.', 'warning');
                releaseSubmit();
                return;
            }

            if (freshBalance < amount) {
                showToast(`❌ Insufficient balance! You have only ${fmtAmt(freshBalance, cfg)} ${cfg.currency}.`, 'error');
                releaseSubmit();
                return;
            }

            settings = await getWithdrawalSettings(user.uid);
        } catch (err) {
            console.error('Pre-check error:', err);
            showToast('❌ Unable to verify your balance. Please check your connection and try again.', 'error');
            releaseSubmit();
            return;
        }

        // v11: 8-digit Security PIN (checked by the server). The account password
        // is asked too when the login is older than ~13 minutes (server rule).
        void settings;
        const needAccount = !(await loginIsFresh());
        pinKit.askPin({
            title: 'Confirm Withdrawal',
            summaryHtml: pendingSummaryHtml,
            needAccount,
            button: '<i class="bi bi-shield-check"></i> Confirm Withdrawal',
            text: 'Enter your <b style="color:#4ade80">8-digit Security PIN</b> and the <b style="color:#93c5fd">6-digit code</b> we e-mail you.',
            otp: { purpose: 'withdraw', getParams: () => ({ walletType, amount: roundTo8(amount), target: address }) },
            onCancel: () => { releaseSubmit(); },
            onSubmit: async (pin, otp) => {
                try {
                    return await runWithdrawal(user, { walletType, amount, address, cfg, saveAddr, pin, otp });
                } catch (err) {
                    console.error('Withdrawal error:', err);
                    showToast('⚠️ Unexpected error. If your balance changed, DO NOT submit again — refresh the page to check.', 'warning', 9000);
                    return { done: true };
                }
            }
        }).then((r) => { if (r === 'done') releaseSubmit(); });
    });
}

// ============================================================
// 🔥 REFRESH UI (local state only — zero downloads)
// ============================================================
function refreshUI() {
    renderWithdrawalUI();
    attachOptionHandlers();
    attachWithdrawHandler(state.user);
    initializeWithdrawalAddressUI();
}

function fillSidebar(userData, uid) {
    const name = String(userData.name || 'User');
    const sidebarName = document.getElementById('sidebarName');
    const sidebarUserId = document.getElementById('sidebarUserId');
    const sidebarAvatar = document.getElementById('sidebarAvatar');
    const referralBadge = document.getElementById('referralBadge');
    if (sidebarName) sidebarName.textContent = name;
    if (sidebarUserId) sidebarUserId.textContent = 'ID: ' + (uid || userData.uid || userData.username || '---');
    if (sidebarAvatar) sidebarAvatar.textContent = (name.trim().charAt(0) || 'U').toUpperCase();
    if (referralBadge) referralBadge.textContent = userData.totalReferrals || 0;
}

// Live balances of the 3 withdrawable wallets (tiny nodes)
let liveOffs = [];
function attachLiveBalances(uid) {
    liveOffs.forEach((f) => { try { f(); } catch (_) {} });
    liveOffs = WALLET_ORDER.map((w) => onValue(ref(db, `users/${uid}/${w}`), (s) => {
        if (!state.userData) return;
        const v = roundTo8(s.exists() ? s.val() : 0);
        if (v === roundTo8(state.userData[w])) return;
        state.userData[w] = v;
        const cfg = WITHDRAW_CONFIG[w];
        const el = document.getElementById('bal_' + w);
        if (el) el.innerHTML = `${escapeHtml(fmtAmt(v, cfg))} <small>${cfg.currency}</small>`;
        const opt = document.querySelector(`.wd-option[data-wallet="${w}"] .o-bal`);
        if (opt) opt.textContent = `${fmtAmt(v, cfg)} ${cfg.currency}`;
        if (document.getElementById('selectedWallet')?.value === w) {
            const avail = document.getElementById('availableBalance');
            if (avail) avail.textContent = `${fmtAmt(v, cfg)} ${cfg.currency}`;
            updateFeePreview();
        }
    }));
}
window.addEventListener('pagehide', () => liveOffs.forEach((f) => { try { f(); } catch (_) {} }));

// ============================================================
// 🔥 MAIN
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = 'login.html';
        return;
    }
    if (state.initUid === user.uid) return;
    state.initUid = user.uid;

    try {
        try {
            await withTimeout(reconcileActiveWithdrawal(user.uid), 15000);
        } catch (err) {
            console.warn('Reconcile skipped:', err);
        }

        const [userData, , withdrawals] = await withTimeout(Promise.all([
            getUserSummary(user.uid),
            getWithdrawalSettings(user.uid, true),
            getWithdrawalHistory(user.uid),
            loadWithdrawSettings()
        ]), 30000);

        if (!userData) {
            window.location.href = 'dashboard.html';
            return;
        }

        if (userData.banned === true || userData.banned === 'true') {
            showToast('Your account has been banned. Please contact support.', 'error');
            try { await signOut(auth); } catch (_) {}
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }

        if (!pinKit) pinKit = createPinKit({ auth, db, fns, toast: showToast });
        state.user = user;
        state.userData = userData;
        state.withdrawals = withdrawals;
        fillSidebar(userData, user.uid);
        refreshUI();
        attachLiveBalances(user.uid);
        attachPasswordEyeToggles();

        // One-time legacy index build — in background, never blocks the page
        migrateLegacyWithdrawalIndex(user.uid).then(async (ran) => {
            if (!ran) return;
            state.withdrawals = await getWithdrawalHistory(user.uid);
            const body = document.getElementById('historyBody');
            if (body) body.innerHTML = buildHistoryHtml(state.withdrawals);
        }).catch((e) => console.warn('History index migration skipped:', e));

    } catch (error) {
        state.initUid = null;
        console.error('Error loading withdrawal page:', error);
        const container = document.getElementById('withdrawalContent');
        if (container) {
            container.innerHTML = `
                <div class="empty-state" style="padding: 60px 20px;">
                    <i class="bi bi-exclamation-triangle" style="color:var(--red);opacity:0.8;"></i>
                    <h4 style="color:#fff;margin-bottom:8px;">Error Loading Page</h4>
                    <p style="color:var(--text-muted);margin-bottom:20px;">
                        ${escapeHtml(error.message || 'Please check your internet connection.')}
                    </p>
                    <button class="btn-primary-custom" onclick="location.reload()" style="max-width:200px;margin:0 auto;">
                        <i class="bi bi-arrow-clockwise"></i> Refresh Page
                    </button>
                </div>
            `;
        }
    }
});

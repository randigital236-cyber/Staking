// ============================================================
// v7 (22 Dec 2026): NEW PACKAGE RULES (needs Functions v3.9)
// - 6 Months Plan: minimum $10, maximum $50, only ONCE per member.
//   After a member has taken it, the 6 Months card is hidden for him.
// - 12 Months and 18 Months: minimum $10, any amount above (no maximum).
// - Bonus % and Fixed plans unchanged. The server checks the same rules.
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
//
// v4 (8 Dec 2026): CLOUD FUNCTIONS
// - The purchase is done by the SERVER (function buyPackage): balance check,
//   wallet debit, package, transaction, locked RND, royalty business and
//   the 5-level referral commission — all on the server. The page only
//   sends: plan, amount, payment method and a request ID (a retry of the
//   same attempt can never buy twice).
// - Same plans, same numbers, same design, same history.
//
// v6 (11 Dec 2026): FIXED WALLET (needs Functions v3.2)
// - New 5th plan "12 Months Fixed": 100% bonus, minimum $10 (plan 'fixed12').
// - 6 Months Fixed stays 40%. Fixed plans are shown in their own row.
// - New Fixed packages put ALL RND in the member's Fixed Wallet (shown on
//   the dashboard). No daily release; after maturity the company releases
//   it to the RND Wallet. No release schedule is shown here.
// - Fixed packages bought before v6 keep their old text (unlock date,
//   everything released on that day).
// - Footer domain → staking.rndrandigital.com.
//
// v5 (8 Dec 2026): 6 MONTHS FIXED PACKAGE
// - New 4th plan "6 Months Fixed": 40% bonus, minimum $10, no maximum.
//   All RND stays locked 180 days, then 100% is released in one go to the
//   RND Wallet (the server does it — plan id 'fixed6').
// - Package History shows "Fixed", the unlock date and the days left.
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import {
    getDatabase, ref, get, update, runTransaction, onValue,
    query, orderByChild, orderByKey, equalTo, limitToFirst, startAt, endAt, increment
} from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";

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
const fns = getFunctions(app, 'asia-southeast1');

// ============================================================
// PLANS (unchanged)
// ============================================================
const PLANS = [
    { id: '6months',  name: '6 Months Plan',  days: 180, bonus: 25,  minAmount: 10, maxAmount: 50, oncePerUser: true, css: 'p6' },
    { id: '12months', name: '12 Months Plan', days: 365, bonus: 60,  minAmount: 10, css: 'p12' },
    { id: '18months', name: '18 Months Plan', days: 540, bonus: 100, minAmount: 10, css: 'p18' },
    // FIXED (v6): all RND → Fixed Wallet, released by the company after maturity
    { id: 'fixed6',   name: '6 Months Fixed',  days: 180, bonus: 40,  minAmount: 10,  css: 'pfx',   fixed: true },
    { id: 'fixed12',  name: '12 Months Fixed', days: 365, bonus: 100, minAmount: 10,  css: 'pfx12', fixed: true, isNew: true }
];

// v7: has the member already taken this plan? (same check as the server;
// refunded / cancelled packages don't count; old records without planId
// are matched by name or days + bonus)
function isPlanPkg(p, plan) {
    if (!p || typeof p !== 'object') return false;
    if (p.planId) return p.planId === plan.id;
    if (p.releaseType === 'fixed') return false;
    const nm = String(p.planName || p.plan || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (nm) return nm === plan.name.toLowerCase() || nm === plan.id;
    return Number(p.planDays) === plan.days && Number(p.bonusPercent) === plan.bonus;
}
const takenOnce = new Set();   // set when the server says "already taken"
function planTaken(plan) {
    if (!plan || !plan.oncePerUser) return false;
    if (takenOnce.has(plan.id)) return true;
    return Object.values(packages || {}).some((p) => isPlanPkg(p, plan) && !/refund|cancel|reject|failed/i.test(String((p && p.status) || '')));
}
const visiblePlans = (fixed) => PLANS.filter((p) => !!p.fixed === fixed && !planTaken(p));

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

// Fixed plan: unlock date (India date, same as the server: today + 180 days)
function unlockDateText(fromTs, days) {
    return new Date(num(fromTs) + days * 86400000).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
}
function fixedUnlockText(p) {
    if (p.maturityDate && /^\d{4}-\d{2}-\d{2}$/.test(p.maturityDate)) {
        return new Date(p.maturityDate + 'T00:00:00+05:30').toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
    }
    return unlockDateText(p.purchaseDate || p.timestamp, num(p.planDays) || 180);
}
function fixedDaysLeft(p) {
    const end = p.maturityDate ? Date.parse(p.maturityDate + 'T00:00:00+05:30') : num(p.purchaseDate || p.timestamp) + (num(p.planDays) || 180) * 86400000;
    return Math.max(0, Math.ceil((end - Date.now()) / 86400000));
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
    const dailyRelease = plan.fixed ? 0 : round8(totalRND / plan.days);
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
// ATOMIC PURCHASE
// ============================================================
async function processAtomicPurchase(uid, plan, amount, methodKey, staking, price, att) {
    if (!PAYMENT_METHODS[methodKey]) return { success: false, error: 'Invalid payment method.' };
    let r;
    try {
        r = (await httpsCallable(fns, 'buyPackage', { timeout: 70000 })({ planId: plan.id, amount: round2(amount), method: methodKey, requestId: att.requestId })).data || {};
    } catch (err) {
        console.error('buyPackage call failed:', err);
        const code = String(err && (err.code || '') || '');
        if (code.includes('aborted')) return { success: false, error: err.message || 'Another request is still running. Please wait a few seconds.' };
        if (code.includes('permission-denied')) return { success: false, error: 'Your account has been banned.' };
        throw new Error('Network problem');
    }
    if (!r.ok) return { success: false, error: r.error || 'Purchase failed. No balance was deducted.' };
    // fresh data from the server's write
    const [pk, ...w] = await Promise.all([readSmall(`users/${uid}/packages`), ...PAY_WALLETS.map((k) => readSmall(`users/${uid}/${k}`))]);
    packages = pk || {};
    PAY_WALLETS.forEach((k, i) => { wallets[k] = round2(w[i]); });
    return { success: true, packageId: r.packageId, already: !!r.already, pay: r.pay, totalRND: r.totalRND, dailyRelease: r.dailyRelease };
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
    if (selectedPlan.maxAmount && res.amount > selectedPlan.maxAmount) res.errors.push(`Maximum for ${selectedPlan.name} is $${selectedPlan.maxAmount}.`);
    if (planTaken(selectedPlan)) res.errors.push(`You have already taken the ${selectedPlan.name}. It can be taken only once.`);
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
        if (selectedPlan.fixed) {
            rows.push(`<div class="bp-row rnd"><span class="k">Goes to</span><span class="v">Fixed Wallet<small>matures ${escapeHtml(unlockDateText(Date.now(), selectedPlan.days))} • no daily release</small></span></div>`);
        } else {
            rows.push(`<div class="bp-row rnd"><span class="k">Daily release</span><span class="v">${fmtRnd(v.staking.dailyRelease)}<small>for ${selectedPlan.days} days, from tomorrow</small></span></div>`);
        }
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
        else if (selectedPlan && selectedPlan.maxAmount && isFinite(amount) && round2(amount) > selectedPlan.maxAmount) msg = `Maximum for ${selectedPlan.name} is $${selectedPlan.maxAmount}.`;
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
    const isFixed = p.releaseType === 'fixed';
    const isFixedWallet = isFixed && p.releaseMode === 'admin';   // v6: Fixed Wallet package
    const daysLeft = isFixed ? fixedDaysLeft(p) : 0;
    const lockPct = isFixed ? (active ? Math.min(100, Math.max(0, (1 - daysLeft / (num(p.planDays) || 180)) * 100)) : 100) : 0;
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
            ${isFixed ? `<span class="pkg-status fixed"><i class="bi bi-lock-fill"></i>Fixed</span>` : ''}
          </div>
          <div class="pkg-amount">${fmtUsd(p.usdtAmount)}<small>${fmtRnd(total, 2)}</small></div>
        </div>
        ${isFixed
            ? `<div class="pkg-progress fixed" title="${lockPct.toFixed(1)}% of lock time passed"><i style="width:${lockPct.toFixed(2)}%"></i></div>`
            : `<div class="pkg-progress" title="${progress.toFixed(1)}% released"><i style="width:${progress.toFixed(2)}%"></i></div>`}
        <div class="pkg-meta">
          ${isFixedWallet && active ? `<span>In Fixed Wallet</span><span>${daysLeft > 0 ? `Matures <b>${escapeHtml(fixedUnlockText(p))}</b></span><span><b>${daysLeft}</b> day${daysLeft === 1 ? '' : 's'} left` : '<b>Matured</b>'}</span>` : ''}
          ${isFixed && !isFixedWallet && active ? `<span>Unlocks <b>${escapeHtml(fixedUnlockText(p))}</b></span><span><b>${daysLeft}</b> day${daysLeft === 1 ? '' : 's'} left</span>` : ''}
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

// One plan card (daily or fixed)
function planCardHtml(plan) {
              const ex = calculateStaking(plan.minAmount, rndPrice, plan);
              return `
              <button type="button" class="plan-card ${plan.css}" data-plan-id="${plan.id}" aria-pressed="false">
                <span class="pc-check"><i class="bi bi-check-lg"></i></span>
                <span class="pc-name">${escapeHtml(plan.name)}</span>
                <span class="pc-bonus">${plan.bonus}%<small>bonus</small></span>
                <span class="pc-min">${plan.maxAmount ? `<b>$${plan.minAmount} – $${plan.maxAmount}</b> • one time only` : `Minimum <b>$${plan.minAmount}</b> • no maximum`} • ${plan.days} days</span>
                ${plan.isNew ? '<span class="pc-new">NEW</span>' : ''}
                <ul>
                  <li><i class="bi bi-check-circle-fill"></i>${plan.bonus}% bonus RND</li>
                  ${plan.fixed ? `
                  <li><i class="bi bi-check-circle-fill"></i>All RND in your Fixed Wallet</li>
                  <li><i class="bi bi-check-circle-fill"></i>Matures after ${plan.days} days</li>
                  <li><i class="bi bi-check-circle-fill"></i>No daily release</li>` : `
                  <li><i class="bi bi-check-circle-fill"></i>Fixed daily release</li>
                  <li><i class="bi bi-check-circle-fill"></i>${plan.days} days lock</li>
                  <li><i class="bi bi-check-circle-fill"></i>Pending release support</li>`}
                </ul>
                <span class="pc-example">$${plan.minAmount} → <b>${fmtRnd(ex.totalRND, 2)}</b> • ${plan.fixed ? 'Fixed Wallet' : `Daily <b>${fmtRnd(ex.dailyRelease)}</b>`}</span>
              </button>`;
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
        <div class="plan-group-title"><i class="bi bi-calendar2-check"></i>Daily release plans</div>
        <div class="plan-grid daily">
          ${visiblePlans(false).map(planCardHtml).join('')}
        </div>
        <div class="plan-group-title fixed"><i class="bi bi-safe"></i>Fixed plans <small>• all RND goes to your Fixed Wallet</small></div>
        <div class="plan-grid fixed">
          ${visiblePlans(true).map(planCardHtml).join('')}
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
    if (!plan || planTaken(plan)) return;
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
        if (plan.maxAmount) input.max = String(plan.maxAmount); else input.removeAttribute('max');
        if (!input.value || num(input.value) < plan.minAmount || (plan.maxAmount && num(input.value) > plan.maxAmount)) input.value = String(plan.minAmount);
    }
    const qa = $('quickAmounts');
    if (qa) {
        const amounts = plan.maxAmount ? [10, 20, 30, plan.maxAmount] : (plan.fixed ? [10, 100, 500, 1000] : [10, 50, 100, 500]);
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
            attempt = { key, requestId: Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12) };
        }

        const staking = calculateStaking(v.amount, rndPrice, selectedPlan);
        const res = await processAtomicPurchase(currentUserId, selectedPlan, v.amount, selectedMethod, staking, rndPrice, attempt);

        if (!res.success) {
            showToast(res.error, 'error');
            // v7: server says this plan was already taken → hide it now
            if (/only once/i.test(res.error || '') && selectedPlan && selectedPlan.oncePerUser) {
                takenOnce.add(selectedPlan.id);
                closeConfirm(); selectedPlan = null; attempt = null; renderPage(); return;
            }
            if (/Duplicate|banned/.test(res.error)) attempt = null;
            return;
        }

        closeConfirm();
        attempt = null;
        showToast(selectedPlan.fixed
            ? `${selectedPlan.name} purchased! ${fmtRnd(staking.totalRND, 2)} added to your Fixed Wallet.`
            : `${selectedPlan.name} purchased! ${fmtRnd(staking.totalRND, 2)} locked. Daily release ${fmtRnd(staking.dailyRelease)} starts tomorrow.`, 'success');

        // Commission + royalty business were done by the server in the same request
        historyShown = HISTORY_PAGE;
        renderHistory();
        renderWallets();
        if ($('payAmount')) $('payAmount').value = String(selectedPlan.minAmount);
        // v7: one-time plan just bought → hide its card
        if (selectedPlan.oncePerUser) { selectedPlan = null; renderPage(); }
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

        // Pre-select a plan from ?plan=6months / 12months / 18months / fixed6 / fixed12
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

// ============================================================
// RANK REWARD - v14 (11 Dec 2026)
// v14: OWN-PACKAGE CONDITION REMOVED (needs Functions v3.2)
//   - A rank reward needs ONLY Team Business now. The "Package Investment"
//     bars and texts are gone (rank-config.js minPackage = 0).
//   - EARNING LIMIT: if the server held a reward (status 'held'), the card
//     shows "On Hold" with the paid part and the held part, and how it is
//     released (after the member buys a new package). Held counts as done
//     for claiming, so the page never asks the server again for it.
//   - Firebase cost: the live listener on the member's whole packages list
//     was removed (it was only needed for the package condition).
//   - Team Business wording: no longer "5-level". Domain → .com.
// ----- older notes -----
// RANK REWARD - v10 (2026 redesign)
// ============================================================
// NEW RULE: a rank reward needs BOTH
//   1. Team Business  (unchanged amounts)
//   2. Own cumulative package investment (NEW):
//      Executive $100 • Senior Executive $100 • Manager $150
//      Senior Manager $200 • Diamond $250
// Numbers live in rank-config.js (one central place).
//
// FIXES vs v9
// - DUPLICATE-PROOF: v9 could pay the same reward twice when the page
//   was open in two tabs / two phones at the same moment. Now each rank
//   is first CLAIMED with a transaction on
//   users/{uid}/_rankRewardsClaimed/{rank}; only the tab that wins the
//   claim credits it. Transaction ID is fixed per rank (rank_<rank>).
// - Credit is still ONE atomic write: Deposit Wallet + transaction +
//   rankRewards record + claimed flag together.
// - Package investment = only real purchases (status active/completed,
//   not refunded), each package counted once.
// - Refreshing the page never pays again.
// - Old rewards already credited stay as they are.
// v12: DIAMOND ROYALTY — AUTOMATIC
//   - After Diamond, 5% of the company's total business (from the day after
//     the user became Diamond) goes to the Royalty Pool, shared EQUALLY among
//     all qualified Diamonds of that month. Lifetime, month after month.
//   - Monthly condition: at least 1 direct ID with $100+ of packages bought
//     in that month (India time).
//   - Everyone sees the live pool (business added this month, 5% pool,
//     number of Diamonds, royalty distributed so far, monthly history).
//   - After a month ends, the split is fixed once and each qualified
//     Diamond's share is credited automatically to the Deposit Wallet
//     (claim flag + one atomic write, same as rank rewards).
//   - Company business per day comes from royalty/days (buy-package.js v3.1).
//   - Direct referrals are read ONLY for Diamond users (no extra cost for others).
// v13 (8 Dec 2026): CLOUD FUNCTIONS — rank rewards and the Diamond Royalty
//   are credited by the SERVER (function claimRankRewards): same rules,
//   same IDs (rank_<rank>, royalty_<YYYY-MM>), same claim flags, so nothing
//   is ever paid twice. The page only shows the progress and the live pool.
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue, update, runTransaction, increment, query, orderByKey, startAt, endAt } from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";
import { RANK_LEVELS, calcPackageInvestment, rankByBusiness, rankStatus, STATE_LABELS } from "./rank-config.js?v=20261211";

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

const TIMEZONE = 'Asia/Kolkata';
const CLAIM_STALE_MS = 2 * 60 * 1000;

// ============================================================
// DIAMOND ROYALTY SETTINGS (change numbers here)
// ============================================================
const ROYALTY = {
    percent: 5,              // % of the company's total business that goes to the pool
    minDirectsPerMonth: 1,   // direct IDs needed every month
    minDirectPackage: 100,   // each such direct must buy at least this much (USD) in that month
    rankKey: 'diamond',
    settleDelayMs: 60 * 60 * 1000, // month is closed 1 hour after it ends (late purchases)
    maxBackMonths: 12        // unpaid months older than this are not auto-processed
};

// ============================================================
// STATE
// ============================================================
let currentUserId = null;
let profile = {};
let teamBusiness = 0;
let packageInvestment = { total: 0, count: 0 };
let rewards = {};
let serverOffset = 0;
const ready = { tb: false, rw: false, pk: true };   // v14: packages no longer read
let processing = false;
let lastFailAt = 0;
let started = false;
const unsubscribers = [];
// royalty: null = not checked yet, 'loading', or { qualified, list, checkedAt }
let royaltyCheck = null;
let ryData = null;      // { diamonds, months, days, month } | { error: true }
let ryLoading = false;
let ryStarted = false;
let ryBusy = false;
let ryFailAt = 0;

// ============================================================
// HELPERS
// ============================================================
const $ = (id) => document.getElementById(id);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function money(v) {
    return '$' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function money0(v) {
    return '$' + num(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
}
function serverNow() { return Date.now() + serverOffset; }
function todayKey() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(serverNow()));
}
function formatDateTime(ts) {
    if (!ts) return 'N/A';
    return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: TIMEZONE }).format(new Date(num(ts)));
}
function monthKey(ts) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit' }).format(new Date(num(ts))).slice(0, 7);
}
function monthLabel(ts) {
    return new Intl.DateTimeFormat('en-IN', { timeZone: TIMEZONE, month: 'long', year: 'numeric' }).format(new Date(num(ts)));
}
function daysLeftInMonth() {
    const today = todayKey();                       // YYYY-MM-DD (India)
    const [y, m, d] = today.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return Math.max(0, last - d);
}
function isCompleted(key) {
    return !!(rewards && rewards[key] && rewards[key].status === 'completed');
}
// v14: held by the earning limit (part paid, rest on hold)
function isHeld(key) {
    return !!(rewards && rewards[key] && rewards[key].status === 'held');
}
// done = credited or held → never claimed again
function isDone(key) { return isCompleted(key) || isHeld(key); }
function randomToken() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function showToast(message, type = 'success') {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast-custom ${type === 'success' ? 'success' : type === 'info' ? 'info' : 'error'}`;
    const icon = document.createElement('i');
    icon.className = 'bi ' + (type === 'success' ? 'bi-check-circle-fill text-success' : type === 'info' ? 'bi-info-circle-fill text-info' : 'bi-exclamation-triangle-fill text-danger');
    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = message;
    toast.append(icon, msg);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 6000);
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

// ============================================================
// RANK REWARDS — done by the SERVER (Cloud Function claimRankRewards)
// The server checks Team Business + own package investment again,
// credits each reward once (same IDs rank_<rank>, same claim flags)
// and also pays any finished-month Diamond Royalty.
// ============================================================
const askedKeys = new Set();       // ranks already sent to the server on this visit
let royaltyAsked = false;          // royalty asked once per visit

async function serverClaim() {
    if (processing || !currentUserId) return;
    if (Date.now() - lastFailAt < 30000) return;
    processing = true;
    try {
        const r = (await httpsCallable(fns, 'claimRankRewards', { timeout: 130000 })({})).data || {};
        const credited = Array.isArray(r.credited) ? r.credited : [];
        const royalty = Array.isArray(r.royalty) ? r.royalty : [];
        if (credited.length) {
            const total = credited.reduce((s, l) => s + num(l.reward), 0);
            showToast(`🏆 ${credited.map((l) => l.rank).join(', ')} reward ${money0(total)} credited to your Deposit Wallet!`, 'success');
        }
        if (royalty.length) {
            const total = royalty.reduce((s, c) => s + num(c.amount), 0);
            showToast(`💎 Diamond Royalty ${money(total)} credited to your Deposit Wallet!`, 'success');
            ryStarted = true; ryData = null; loadRoyalty();
        }
    } catch (error) {
        console.error('Rank reward claim failed:', error);
        lastFailAt = Date.now();
        const code = String(error && error.code || '');
        if (!code.includes('aborted')) showToast('Rank reward could not be credited right now. Nothing was changed. Please refresh in a moment.', 'error');
    } finally {
        processing = false;
    }
}

async function processEligible() {
    if (!currentUserId) return;
    const pending = RANK_LEVELS.filter((l) => l.reward > 0 && !isDone(l.key) &&
        rankStatus(l, teamBusiness, packageInvestment.total, false).state === 'eligible' && !askedKeys.has(l.key));
    if (pending.length === 0) return;
    pending.forEach((l) => askedKeys.add(l.key));
    await serverClaim();
}

// ============================================================
// DIAMOND ROYALTY (v12) — automatic monthly royalty
// ============================================================
// Data (Firebase, small nodes):
//   royalty/days/{YYYY-MM-DD}/business  company business of that day (buy-package.js adds it)
//   royalty/diamonds/{uid}              { since, name } — registered when a user becomes Diamond
//   royalty/months/{YYYY-MM}/settlement final split of a finished month (made once)
//   royalty/months/{YYYY-MM}/paid/{uid} each Diamond's credited share
// Rules of the split:
//   - Business of a day counts for a Diamond only from the day AFTER he became Diamond.
//   - Each day's 5% is shared equally among the qualified Diamonds of that month
//     who were Diamond before that day (1 Diamond = all, 2 = half each …).
//   - Qualified = at least 1 direct ID with $100+ of packages bought in that month.
//   - Lifetime: every month again, as long as the monthly condition is met.
//   - After a month ends, the first Diamond who opens this page fixes the split
//     (settlement, made once), then every Diamond's share is credited ONCE to
//     his Deposit Wallet automatically (same duplicate-proof claim as rank rewards).
function dayKey(ts) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(num(ts)));
}
function lastDayOfMonth(m) {
    const [y, mo] = m.split('-').map(Number);
    return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
}
function addMonths(m, n) {
    const [y, mo] = m.split('-').map(Number);
    const d = new Date(Date.UTC(y, mo - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
// first moment of the next month, India time
function monthEndTs(m) {
    const [y, mo] = m.split('-').map(Number);
    return Date.UTC(y, mo, 1) - 330 * 60 * 1000;
}
function monthNameOf(m) {
    const [y, mo] = m.split('-').map(Number);
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(y, mo - 1, 15)));
}
const floor2 = (v) => Math.floor(num(v) * 100 + 1e-6) / 100;
const round2 = (v) => Math.round(num(v) * 100) / 100;

function isDiamond() {
    return isDone(ROYALTY.rankKey);
}

// Daily company business of one month → { 'YYYY-MM-DD': amount }
async function readMonthDays(m) {
    const snap = await get(query(ref(db, 'royalty/days'), orderByKey(), startAt(`${m}-01`), endAt(`${m}-31`)));
    const out = {};
    snap.forEach((c) => { out[c.key] = num(c.val() && c.val().business); });
    return out;
}

function diamondList(raw) {
    return Object.entries(raw || {})
        .filter(([, v]) => v && num(v.since) > 0)
        .map(([uid, v]) => ({ uid, since: num(v.since), sinceDay: dayKey(v.since), name: String(v.name || '') }));
}

// Directs of `uid` with $100+ of packages bought in month m (India). Throws on read errors.
async function directsForMonth(uid, m) {
    const listSnap = await get(ref(db, `users/${uid}/directReferrals`));
    const members = Object.entries(listSnap.val() || {}).map(([k, v]) => ({
        uid: (v && typeof v === 'object' && v.uid) ? String(v.uid) : k,
        name: (v && typeof v === 'object' && v.name) ? String(v.name) : ''
    })).filter((x) => x.uid && x.uid !== uid);

    const qualified = [];
    for (let i = 0; i < members.length; i += 10) {
        const part = members.slice(i, i + 10);
        const snaps = await Promise.all(part.map((x) => get(ref(db, `users/${x.uid}/packages`))));
        part.forEach((x, j) => {
            let total = 0;
            for (const p of Object.values(snaps[j].val() || {})) {
                if (!p || typeof p !== 'object') continue;
                const st = String(p.status || '').toLowerCase();
                if ((st !== 'active' && st !== 'completed') || p.refunded === true) continue;
                const t = num(p.purchaseDate || p.timestamp);
                if (!t || monthKey(t) !== m) continue;
                total += num(p.totalAmount ?? p.usdtAmount);
            }
            if (total >= ROYALTY.minDirectPackage) qualified.push({ ...x, amount: round2(total) });
        });
    }
    return { list: qualified, total: members.length, qualified: qualified.length >= ROYALTY.minDirectsPerMonth };
}

// Split of one month. qualifiedSet = null → assume every Diamond qualifies (live estimate)
function splitMonth(days, diamonds, qualifiedSet) {
    let business = 0, counted = 0, pool = 0;
    const raw = {};
    for (const [d, amount] of Object.entries(days)) {
        business += amount;
        const active = diamonds.filter((x) => x.sinceDay < d);
        if (!active.length) continue;
        counted += amount;
        const dayPool = amount * ROYALTY.percent / 100;
        pool += dayPool;
        const elig = qualifiedSet ? active.filter((x) => qualifiedSet.has(x.uid)) : active;
        if (!elig.length) continue;
        elig.forEach((x) => { raw[x.uid] = (raw[x.uid] || 0) + dayPool / elig.length; });
    }
    const shares = {};
    let distributed = 0;
    for (const [uid, v] of Object.entries(raw)) {
        const a = floor2(v);
        if (a > 0) { shares[uid] = a; distributed += a; }
    }
    return { business: round2(business), counted: round2(counted), pool: round2(pool), shares, distributed: round2(distributed) };
}

// ---------- load (small reads, once per visit) ----------
async function loadRoyalty() {
    if (ryLoading) return;
    ryLoading = true;
    try {
        const m = monthKey(serverNow());
        const [dSnap, mSnap, days] = await Promise.all([
            get(ref(db, 'royalty/diamonds')),
            get(ref(db, 'royalty/months')),
            readMonthDays(m)
        ]);
        ryData = { diamonds: diamondList(dSnap.val()), months: mSnap.val() || {}, days, month: m };
    } catch (err) {
        console.warn('Royalty data not available:', err && err.message);
        ryData = { error: true };
    } finally {
        ryLoading = false;
    }
    renderRoyalty();
    if (isDiamond()) {
        if (royaltyCheck === null) checkRoyaltyQualification(currentUserId);
        processRoyalty();
    }
}

async function checkRoyaltyQualification(uid) {
    if (royaltyCheck === 'loading') return;
    royaltyCheck = 'loading';
    renderRoyalty();
    try {
        royaltyCheck = { ...(await directsForMonth(uid, monthKey(serverNow()))), checkedAt: serverNow() };
    } catch (err) {
        console.warn('Royalty check failed:', err);
        royaltyCheck = { error: true };
    }
    renderRoyalty();
}

// ---------- royalty payment: the SERVER settles finished months and pays ----------
async function processRoyalty() {
    if (royaltyAsked || !isDiamond() || !ryData || ryData.error) return;
    royaltyAsked = true;
    ryBusy = true; renderRoyalty();
    try { await serverClaim(); } finally { ryBusy = false; renderRoyalty(); }
}

// ---------- render ----------
function renderRoyalty() {
    const box = $('royaltySection');
    if (!box) return;
    const diamondLvl = RANK_LEVELS.find((l) => l.key === ROYALTY.rankKey) || RANK_LEVELS[RANK_LEVELS.length - 1];
    const rules = `
        <ul class="ry-rules">
          <li><i class="bi bi-gem"></i><span>From the day after a member becomes <b>Diamond</b>, <b>${ROYALTY.percent}% of the company's total business</b> goes into the Royalty Pool.</span></li>
          <li><i class="bi bi-people"></i><span>The pool is <b>shared equally</b> among all qualified Diamonds: 1 Diamond gets all of it, 2 Diamonds get half each, 3 Diamonds a third each…</span></li>
          <li><i class="bi bi-person-plus"></i><span>Monthly condition: at least <b>${ROYALTY.minDirectsPerMonth} direct ID</b> in that month with a package of <b>$${ROYALTY.minDirectPackage} or more</b>.</span></li>
          <li><i class="bi bi-infinity"></i><span><b>Lifetime royalty</b> — every month the condition is met, the share is paid again.</span></li>
          <li><i class="bi bi-wallet2"></i><span>After the month ends, each qualified Diamond's share is credited <b>automatically</b> to the Deposit Wallet.</span></li>
        </ul>`;

    // ----- live pool (everyone sees it) -----
    let poolHtml;
    let est = null;
    if (ryData === null) {
        poolHtml = `<div class="ry-status wait"><span class="spinner-border spinner-border-sm"></span> Loading royalty pool…</div>`;
    } else if (ryData.error) {
        poolHtml = `<div class="ry-status wait"><i class="bi bi-info-circle"></i> Royalty pool details are not available right now. <button type="button" class="ry-retry" id="ryReload">Retry</button></div>`;
    } else {
        const diamonds = ryData.diamonds;
        est = splitMonth(ryData.days, diamonds, null);
        const totalPaid = Object.values(ryData.months).reduce((s, x) => s + num(x && x.settlement && x.settlement.distributed), 0);
        poolHtml = `
          <div class="ry-pool">
            <div class="rs violet"><div class="n">${money(est.pool)}</div><div class="l">Royalty Pool • ${escapeHtml(monthNameOf(ryData.month))}</div></div>
            <div class="rs"><div class="n">${money0(est.counted)}</div><div class="l">Business added to royalty this month</div></div>
            <div class="rs"><div class="n">${diamonds.length}</div><div class="l">Diamond${diamonds.length === 1 ? '' : 's'} in royalty</div></div>
            <div class="rs gold"><div class="n">${money(totalPaid)}</div><div class="l">Royalty distributed so far</div></div>
          </div>
          ${diamonds.length === 0 ? `<div class="ry-status wait ry-first"><i class="bi bi-stars"></i> No Diamond yet — the Royalty Pool starts from the first Diamond. Be the first!</div>` : ''}`;
    }

    // ----- history of finished months -----
    let historyHtml = '';
    if (ryData && !ryData.error) {
        const rows = Object.keys(ryData.months).filter((m) => ryData.months[m] && ryData.months[m].settlement)
            .sort().reverse().slice(0, 12);
        if (rows.length) {
            historyHtml = `
              <div class="ry-sub">Monthly royalty history</div>
              <div class="ry-table-wrap"><table class="ry-table">
                <thead><tr><th>Month</th><th>Business</th><th>Pool (${ROYALTY.percent}%)</th><th>Qualified</th>${isDiamond() ? '<th>Your share</th>' : ''}</tr></thead>
                <tbody>${rows.map((m) => {
                    const st = ryData.months[m].settlement;
                    const mine = num(st.shares && st.shares[currentUserId]);
                    const paid = ryData.months[m].paid && ryData.months[m].paid[currentUserId];
                    return `<tr><td>${escapeHtml(monthNameOf(m))}</td><td>${money0(st.countedBusiness)}</td><td>${money(st.pool)}</td><td>${num(st.qualifiedCount)} / ${num(st.diamonds)}</td>${isDiamond() ? `<td>${mine > 0 ? `<b class="${paid ? 'ok-t' : ''}">${money(mine)}</b> ${paid ? '<i class="bi bi-check-circle-fill ok-t" title="Credited"></i>' : '<span class="ry-dim">pending</span>'}` : '<span class="ry-dim">—</span>'}</td>` : ''}</tr>`;
                }).join('')}</tbody>
              </table></div>`;
        }
    }

    if (!isDiamond()) {
        const st = rankStatus(diamondLvl, teamBusiness, packageInvestment.total, false);
        box.innerHTML = `
          <div class="ry-card locked">
            <div class="ry-head">
              <div class="ry-ico">💎</div>
              <div class="ry-title"><b>Diamond Royalty</b><span>${ROYALTY.percent}% of company business • shared among Diamonds • lifetime</span></div>
              <span class="st-pill st-both_pending"><i class="bi bi-lock-fill"></i> Unlocks at Diamond</span>
            </div>
            ${poolHtml}
            ${rules}
            <div class="ry-progress">
              <div class="bar-head"><span>Your progress to Diamond (Team Business)</span><b>${money0(Math.min(teamBusiness, diamondLvl.minBusiness))} / ${money0(diamondLvl.minBusiness)}</b></div>
              ${bar(teamBusiness, diamondLvl.minBusiness, st.businessOk ? 'ok' : 'tb')}
            </div>
            ${historyHtml}
          </div>`;
        $('ryReload')?.addEventListener('click', () => { ryData = null; renderRoyalty(); loadRoyalty(); });
        return;
    }

    const since = rewards[ROYALTY.rankKey] && rewards[ROYALTY.rankKey].creditedAt;
    const monthName = monthLabel(serverNow());
    let statusHtml;
    if (royaltyCheck === null || royaltyCheck === 'loading') {
        statusHtml = `<div class="ry-status wait"><span class="spinner-border spinner-border-sm"></span> Checking this month's direct IDs…</div>`;
    } else if (royaltyCheck.error) {
        statusHtml = `<div class="ry-status wait"><i class="bi bi-wifi-off"></i> Could not check right now. <button type="button" class="ry-retry" id="ryRetry">Retry</button></div>`;
    } else if (royaltyCheck.qualified) {
        statusHtml = `<div class="ry-status ok"><i class="bi bi-check-circle-fill"></i> Qualified for ${escapeHtml(monthName)} royalty</div>`;
    } else {
        const left = daysLeftInMonth();
        statusHtml = `<div class="ry-status warn"><i class="bi bi-exclamation-circle-fill"></i> Not qualified yet for ${escapeHtml(monthName)} — add ${ROYALTY.minDirectsPerMonth} direct ID with a $${ROYALTY.minDirectPackage}+ package (${left} day${left === 1 ? '' : 's'} left this month)</div>`;
    }
    const listHtml = royaltyCheck && royaltyCheck.list && royaltyCheck.list.length
        ? `<div class="ry-list">${royaltyCheck.list.map((x) => `<div class="ry-item"><i class="bi bi-person-check"></i><span>${escapeHtml(x.name || x.uid)}</span><b>${money0(x.amount)}</b></div>`).join('')}</div>`
        : '';
    const myEst = est ? num(est.shares[currentUserId]) : 0;
    const totalMine = ryData && !ryData.error
        ? Object.values(ryData.months).reduce((s, x) => s + num(x && x.paid && x.paid[currentUserId] && x.paid[currentUserId].amount), 0) : 0;
    box.innerHTML = `
      <div class="ry-card active">
        <div class="ry-head">
          <div class="ry-ico">💎</div>
          <div class="ry-title"><b>Diamond Royalty — Active</b><span>Royalty from ${escapeHtml(since ? formatDateTime(since) : 'your Diamond date')} • lifetime</span></div>
          <span class="st-pill st-achieved"><i class="bi bi-gem"></i> Diamond</span>
        </div>
        ${poolHtml}
        <div class="ry-stats">
          <div class="rs violet"><div class="n">${est ? money(myEst) : '—'}</div><div class="l">Your estimated share this month*</div></div>
          <div class="rs"><div class="n">${royaltyCheck && royaltyCheck.list ? royaltyCheck.list.length : '—'} / ${ROYALTY.minDirectsPerMonth}</div><div class="l">$${ROYALTY.minDirectPackage}+ direct IDs this month</div></div>
          <div class="rs gold"><div class="n">${money(totalMine)}</div><div class="l">Royalty received</div></div>
        </div>
        ${statusHtml}
        ${listHtml}
        <div class="ry-note">* Estimate if every Diamond qualifies. The final share is fixed after the month ends and credited automatically to your Deposit Wallet${ryBusy ? ' <span class="spinner-border spinner-border-sm"></span>' : ''}.</div>
        ${historyHtml}
        ${rules}
      </div>`;
    $('ryRetry')?.addEventListener('click', () => { royaltyCheck = null; checkRoyaltyQualification(currentUserId); });
    $('ryReload')?.addEventListener('click', () => { ryData = null; renderRoyalty(); loadRoyalty(); });
}

// ============================================================
// RENDER
// ============================================================
function bar(value, target, cls) {
    const pct = target > 0 ? Math.min(100, (num(value) / target) * 100) : 100;
    return `<div class="pbar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div>`;
}

function renderUI() {
    const name = profile.name || 'User';
    if ($('sidebarName')) $('sidebarName').textContent = name;
    if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + currentUserId;
    if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(name).trim().charAt(0) || 'U').toUpperCase();

    const current = rankByBusiness(teamBusiness);
    const rewardLevels = RANK_LEVELS.filter((l) => l.reward > 0);
    const earned = rewardLevels.filter((l) => isDone(l.key));
    const recs = Object.values(rewards || {}).filter((r) => r && (r.status === 'completed' || r.status === 'held'));
    const paidOf = (r) => (r.status === 'held' ? num(r.paidAmount) : num(r.rewardAmount));
    const totalEarned = recs.reduce((s, r) => s + paidOf(r), 0);
    const totalHeld = recs.filter((r) => r.status === 'held').reduce((s, r) => s + num(r.heldAmount), 0);
    const next = rewardLevels.find((l) => !isDone(l.key));
    const nextSt = next ? rankStatus(next, teamBusiness, packageInvestment.total, false) : null;

    $('rankSummary').innerHTML = `
      <section class="rk-hero">
        <div class="rk-hero-main">
          <div class="rk-badge">${escapeHtml(current.icon)}</div>
          <div>
            <div class="rk-label">Current rank (by Team Business)</div>
            <div class="rk-name">${escapeHtml(current.rank)}</div>
            <div class="rk-sub">${earned.length} of ${rewardLevels.length} rank rewards credited</div>
          </div>
        </div>
        <div class="rk-hero-stats">
          <div class="rs"><div class="n">${money0(teamBusiness)}</div><div class="l">Team Business</div></div>
          ${totalHeld > 0
            ? `<div class="rs held"><div class="n">${money0(totalHeld)}</div><div class="l">On hold (earning limit)</div></div>`
            : `<div class="rs"><div class="n">${earned.length} / ${rewardLevels.length}</div><div class="l">Rewards credited</div></div>`}
          <div class="rs gold"><div class="n">${money0(totalEarned)}</div><div class="l">Rank rewards earned</div></div>
        </div>
      </section>
      ${next ? `
      <section class="section rk-next">
        <div class="section-head"><h2><i class="bi bi-flag"></i>Next reward: ${escapeHtml(next.icon)} ${escapeHtml(next.rank)} — ${money0(next.reward)}</h2>
          <span class="st-pill st-${nextSt.state}">${escapeHtml(STATE_LABELS[nextSt.state])}</span></div>
        <div class="one-bar">
          <div class="bar-head"><span>Team Business</span><b>${money0(teamBusiness)} / ${money0(next.minBusiness)}</b></div>
          ${bar(teamBusiness, next.minBusiness, nextSt.businessOk ? 'ok' : 'tb')}
          <div class="bar-foot">${nextSt.businessOk ? '<span class="ok-t"><i class="bi bi-check-circle-fill"></i> Completed — crediting…</span>' : `${money0(nextSt.businessLeft)} more Team Business needed`}</div>
        </div>
      </section>` : `
      <section class="section card-glass rk-done"><i class="bi bi-trophy-fill"></i> Congratulations! All rank rewards are credited.</section>`}
    `;

    $('rankList').innerHTML = rewardLevels.map((l) => {
        const done = isCompleted(l.key);
        const held = isHeld(l.key);
        const st = rankStatus(l, teamBusiness, 0, done);
        const state = held ? 'held' : st.state;
        const r = rewards[l.key] || {};
        return `
          <div class="rk-card ${state}">
            <div class="rk-card-head">
              <div class="rk-ico">${escapeHtml(l.icon)}</div>
              <div class="rk-title"><b>${escapeHtml(l.rank)}</b><span>Reward ${money0(l.reward)} → Deposit Wallet</span></div>
              <span class="st-pill st-${state}">${done ? '<i class="bi bi-check-circle-fill"></i> ' : held ? '<i class="bi bi-pause-circle-fill"></i> ' : ''}${escapeHtml(STATE_LABELS[state])}</span>
            </div>
            <div class="rk-bars one">
              <div>
                <div class="bar-head"><span>Team Business</span><b>${money0(Math.min(teamBusiness, l.minBusiness))} / ${money0(l.minBusiness)}</b></div>
                ${bar(teamBusiness, l.minBusiness, st.businessOk ? 'ok' : 'tb')}
                ${!done && !held && !st.businessOk ? `<div class="bar-foot">${money0(st.businessLeft)} remaining</div>` : ''}
              </div>
            </div>
            ${held ? `<div class="rk-held"><i class="bi bi-info-circle"></i><span>Paid <b>${money(num(r.paidAmount))}</b> • On hold <b>${money(num(r.heldAmount))}</b><br>Your earning limit is reached. The held amount is paid automatically after you buy a new package. <a href="buy-package.html">Buy package</a> • <a href="earning-overview.html">Earning Overview</a></span></div>` : ''}
            ${done && r.creditedAt ? `<div class="rk-credited"><i class="bi bi-calendar-check"></i> Credited ${escapeHtml(formatDateTime(r.creditedAt))}</div>` : ''}
          </div>`;
    }).join('');

    const history = recs.slice().sort((a, b) => num(b.creditedAt) - num(a.creditedAt));
    $('rankHistory').innerHTML = history.length ? history.map((r) => `
        <div class="h-item">
          <div class="h-ico">🏆</div>
          <div class="h-main"><b>${escapeHtml(r.rank || r.rankKey)}</b><span>${escapeHtml(formatDateTime(r.creditedAt))}</span></div>
          <div class="h-amt">+${r.status === 'held' ? money(num(r.paidAmount)) : money0(r.rewardAmount)}${r.status === 'held' ? `<small class="h-held">${money(num(r.heldAmount))} on hold</small>` : ''}</div>
        </div>`).join('') : '<div class="empty"><i class="bi bi-trophy"></i>No rank rewards yet.</div>';
}

// ============================================================
// DATA (small reads + 3 small listeners)
// ============================================================
function showContent() {
    $('loadingContainer').style.display = 'none';
    $('contentContainer').style.display = 'block';
}
function refresh() {
    if (!(ready.tb && ready.rw && ready.pk)) return;
    renderUI();
    renderRoyalty();
    showContent();
    processEligible();
    if (!ryStarted) {
        ryStarted = true;
        loadRoyalty();
    } else if (isDiamond() && ryData && !ryData.error) {
        if (royaltyCheck === null) checkRoyaltyQualification(currentUserId);
        processRoyalty();
    }
}

async function loadRankData(userId) {
    const fields = ['name', 'banned'];
    const vals = await Promise.all(fields.map((f) => get(ref(db, `users/${userId}/${f}`)).then((s) => s.val())));
    profile = { name: vals[0] };
    if (vals[1] === true || vals[1] === 'true') {
        showToast('Your account has been banned.', 'error');
        try { await signOut(auth); } catch (_) { /* ignore */ }
        setTimeout(() => window.location.replace('login.html'), 1500);
        return;
    }

    unsubscribers.push(onValue(ref(db, `users/${userId}/teamBusiness`), (snap) => {
        teamBusiness = num(snap.val());
        ready.tb = true;
        refresh();
    }, (error) => { console.error('teamBusiness listener error:', error); ready.tb = true; refresh(); }));


    unsubscribers.push(onValue(ref(db, `rankRewards/${userId}`), (snap) => {
        rewards = snap.exists() ? (snap.val() || {}) : {};
        ready.rw = true;
        refresh();
    }, (error) => {
        console.error('rankRewards listener error:', error);
        rewards = {};
        ready.rw = true;
        refresh();
    }));
}

function cleanup() {
    unsubscribers.forEach((off) => { try { off(); } catch (_) { /* ignore */ } });
    unsubscribers.length = 0;
}
window.addEventListener('pagehide', cleanup);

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
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    cleanup();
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
// AUTH
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        cleanup();
        window.location.replace('login.html');
        return;
    }
    if (started) return;
    started = true;
    currentUserId = user.uid;
    try {
        await initServerOffset();
        await loadRankData(user.uid);
    } catch (error) {
        console.error('Error loading rank data:', error);
        started = false;
        $('loadingContainer').innerHTML = `
          <div class="state-box">
            <i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>
            <h4>Could not load rank rewards</h4>
            <p>${escapeHtml(error.message || 'Please check your connection.')}</p>
            <button class="btn-primary-custom" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i> Retry</button>
          </div>`;
    }
});

// ============================================================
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
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue, update, runTransaction, increment } from "firebase/database";
import { RANK_LEVELS, calcPackageInvestment, rankByBusiness, rankStatus, STATE_LABELS } from "./rank-config.js?v=20261203";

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

const TIMEZONE = 'Asia/Kolkata';
const CLAIM_STALE_MS = 2 * 60 * 1000;

// ============================================================
// STATE
// ============================================================
let currentUserId = null;
let profile = {};
let teamBusiness = 0;
let packageInvestment = { total: 0, count: 0 };
let rewards = {};
let serverOffset = 0;
const ready = { tb: false, rw: false, pk: false };
let processing = false;
let lastFailAt = 0;
let started = false;
const unsubscribers = [];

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
function isCompleted(key) {
    return !!(rewards && rewards[key] && rewards[key].status === 'completed');
}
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
// CLAIM + CREDIT (duplicate-proof)
// ============================================================
async function claimOneRank(uid, lvl) {
    const flagRef = ref(db, `users/${uid}/_rankRewardsClaimed/${lvl.key}`);
    const token = randomToken();
    let outcome = null;

    const res = await runTransaction(flagRef, (cur) => {
        outcome = null;
        if (cur === true) { outcome = 'already'; return; }
        if (cur && typeof cur === 'object' && cur.token && (serverNow() - num(cur.at)) < CLAIM_STALE_MS) {
            outcome = 'busy'; return;
        }
        return { token, at: serverNow(), status: 'claiming' };
    });

    const now = serverNow();
    const today = todayKey();
    const baseRecord = {
        rank: lvl.rank,
        rankKey: lvl.key,
        requiredBusiness: lvl.minBusiness,
        requiredPackage: lvl.minPackage,
        rewardAmount: lvl.reward,
        teamBusinessAtReward: teamBusiness,
        packageInvestmentAtReward: packageInvestment.total,
        creditedAt: now,
        creditedDate: today,
        status: 'completed'
    };

    if (!res.committed) {
        if (outcome === 'already' && !isCompleted(lvl.key)) {
            // Paid earlier but the rankRewards record is missing → repair the record only (no money)
            await update(ref(db), {
                [`rankRewards/${uid}/${lvl.key}`]: { ...baseRecord, transactionId: 'repaired_' + now, source: 'repair_system' }
            });
        }
        return null;
    }

    const txId = `rank_${lvl.key}`;
    try {
        // Safety: if this exact reward transaction already exists, only finish the flags
        const existing = await get(ref(db, `users/${uid}/transactions/${txId}`));
        if (existing.exists()) {
            await update(ref(db), {
                [`users/${uid}/_rankRewardsClaimed/${lvl.key}`]: true,
                [`rankRewards/${uid}/${lvl.key}`]: { ...baseRecord, transactionId: txId, source: 'repair_system' }
            });
            return null;
        }

        // ONE atomic write: wallet + transaction + record + flag
        await update(ref(db), {
            [`users/${uid}/depositWallet`]: increment(lvl.reward),
            [`users/${uid}/transactions/${txId}`]: {
                type: 'rank_reward',
                rank: lvl.rank,
                rankKey: lvl.key,
                amount: lvl.reward,
                currency: 'USDT',
                wallet: 'depositWallet',
                requiredTeamBusiness: lvl.minBusiness,
                requiredPackageInvestment: lvl.minPackage,
                teamBusinessAtReward: teamBusiness,
                packageInvestmentAtReward: packageInvestment.total,
                timestamp: now,
                date: today,
                status: 'completed',
                txId,
                description: `🏆 ${lvl.rank} Rank Reward: $${lvl.reward} credited to Deposit Wallet`,
                source: 'rank_reward_system_v10',
                atomic: true
            },
            [`rankRewards/${uid}/${lvl.key}`]: { ...baseRecord, transactionId: txId, source: 'rank_reward_system_v10', atomic: true },
            [`users/${uid}/_rankRewardsClaimed/${lvl.key}`]: true
        });
        return lvl;
    } catch (err) {
        // Release our claim so a later visit can retry (only if it is still ours)
        try {
            await runTransaction(flagRef, (cur) => (cur && typeof cur === 'object' && cur.token === token) ? null : undefined);
        } catch (_) { /* claim expires after 2 minutes anyway */ }
        throw err;
    }
}

async function processEligible() {
    if (processing || !currentUserId) return;
    const pending = RANK_LEVELS.filter((l) => l.reward > 0 && !isCompleted(l.key) &&
        rankStatus(l, teamBusiness, packageInvestment.total, false).state === 'eligible');
    if (pending.length === 0) return;
    if (Date.now() - lastFailAt < 30000) return;

    processing = true;
    const credited = [];
    try {
        for (const lvl of pending) {
            const done = await claimOneRank(currentUserId, lvl);
            if (done) credited.push(done);
        }
        if (credited.length) {
            try { await update(ref(db), { [`users/${currentUserId}/rank`]: rankByBusiness(teamBusiness).rank }); } catch (_) { /* display only */ }
            const total = credited.reduce((s, l) => s + l.reward, 0);
            showToast(`🏆 ${credited.map((l) => l.rank).join(', ')} reward ${money0(total)} credited to your Deposit Wallet!`, 'success');
        }
    } catch (error) {
        console.error('Rank reward claim failed:', error);
        lastFailAt = Date.now();
        showToast('Rank reward could not be credited right now. Nothing was changed. Please refresh in a moment.', 'error');
    } finally {
        processing = false;
    }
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
    const earned = rewardLevels.filter((l) => isCompleted(l.key));
    const totalEarned = Object.values(rewards || {}).filter((r) => r && r.status === 'completed').reduce((s, r) => s + num(r.rewardAmount), 0);
    const next = rewardLevels.find((l) => !isCompleted(l.key));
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
          <div class="rs"><div class="n">${money0(packageInvestment.total)}</div><div class="l">Your package investment</div></div>
          <div class="rs gold"><div class="n">${money0(totalEarned)}</div><div class="l">Rank rewards earned</div></div>
        </div>
      </section>
      ${next ? `
      <section class="section rk-next">
        <div class="section-head"><h2><i class="bi bi-flag"></i>Next reward: ${escapeHtml(next.icon)} ${escapeHtml(next.rank)} — ${money0(next.reward)}</h2>
          <span class="st-pill st-${nextSt.state}">${escapeHtml(STATE_LABELS[nextSt.state])}</span></div>
        <div class="two-bars">
          <div>
            <div class="bar-head"><span>Team Business</span><b>${money0(teamBusiness)} / ${money0(next.minBusiness)}</b></div>
            ${bar(teamBusiness, next.minBusiness, nextSt.businessOk ? 'ok' : 'tb')}
            <div class="bar-foot">${nextSt.businessOk ? '<span class="ok-t"><i class="bi bi-check-circle-fill"></i> Completed</span>' : `${money0(nextSt.businessLeft)} more Team Business needed`}</div>
          </div>
          <div>
            <div class="bar-head"><span>Package Investment</span><b>${money0(packageInvestment.total)} / ${money0(next.minPackage)}</b></div>
            ${bar(packageInvestment.total, next.minPackage, nextSt.packageOk ? 'ok' : 'pk')}
            <div class="bar-foot">${nextSt.packageOk ? '<span class="ok-t"><i class="bi bi-check-circle-fill"></i> Completed</span>' : `${money0(nextSt.packageLeft)} more package investment needed • <a href="buy-package.html">Buy package</a>`}</div>
          </div>
        </div>
      </section>` : `
      <section class="section card-glass rk-done"><i class="bi bi-trophy-fill"></i> Congratulations! All rank rewards are credited.</section>`}
    `;

    $('rankList').innerHTML = rewardLevels.map((l) => {
        const done = isCompleted(l.key);
        const st = rankStatus(l, teamBusiness, packageInvestment.total, done);
        return `
          <div class="rk-card ${st.state}">
            <div class="rk-card-head">
              <div class="rk-ico">${escapeHtml(l.icon)}</div>
              <div class="rk-title"><b>${escapeHtml(l.rank)}</b><span>Reward ${money0(l.reward)} → Deposit Wallet</span></div>
              <span class="st-pill st-${st.state}">${done ? '<i class="bi bi-check-circle-fill"></i> ' : ''}${escapeHtml(STATE_LABELS[st.state])}</span>
            </div>
            <div class="rk-bars">
              <div>
                <div class="bar-head"><span>Team Business</span><b>${money0(Math.min(teamBusiness, l.minBusiness))} / ${money0(l.minBusiness)}</b></div>
                ${bar(teamBusiness, l.minBusiness, st.businessOk ? 'ok' : 'tb')}
                ${!done && !st.businessOk ? `<div class="bar-foot">${money0(st.businessLeft)} remaining</div>` : ''}
              </div>
              <div>
                <div class="bar-head"><span>Package Investment</span><b>${money0(Math.min(packageInvestment.total, l.minPackage))} / ${money0(l.minPackage)}</b></div>
                ${bar(packageInvestment.total, l.minPackage, st.packageOk ? 'ok' : 'pk')}
                ${!done && !st.packageOk ? `<div class="bar-foot">${money0(st.packageLeft)} remaining</div>` : ''}
              </div>
            </div>
            ${done && rewards[l.key] ? `<div class="rk-credited"><i class="bi bi-calendar-check"></i> Credited ${escapeHtml(formatDateTime(rewards[l.key].creditedAt))}</div>` : ''}
          </div>`;
    }).join('');

    const history = Object.values(rewards || {}).filter((r) => r && r.status === 'completed')
        .sort((a, b) => num(b.creditedAt) - num(a.creditedAt));
    $('rankHistory').innerHTML = history.length ? history.map((r) => `
        <div class="h-item">
          <div class="h-ico">🏆</div>
          <div class="h-main"><b>${escapeHtml(r.rank || r.rankKey)}</b><span>${escapeHtml(formatDateTime(r.creditedAt))}</span></div>
          <div class="h-amt">+${money0(r.rewardAmount)}</div>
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
    showContent();
    processEligible();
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

    unsubscribers.push(onValue(ref(db, `users/${userId}/packages`), (snap) => {
        packageInvestment = calcPackageInvestment(snap.exists() ? snap.val() : {});
        ready.pk = true;
        refresh();
    }, (error) => { console.error('packages listener error:', error); ready.pk = true; refresh(); }));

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

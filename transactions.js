// transactions.js - v4 (11 Dec 2026) - LOW FIREBASE BANDWIDTH
//
// v4: matches the server (Functions v3.3)
//   - NEW type fixed_release: "Fixed Wallet → RND Wallet" (+RND), shown
//     under the "Releases" filter and in the release total.
//   - Fixed packages show "All RND → Fixed Wallet" (no daily release line).
//   - Rank Reward: on-hold part, "released from hold" and Diamond Royalty
//     shown clearly.
//   - Referral Commission: package amount, level %, and the part not paid
//     because of the earning limit (if any).
//   - Withdrawal status "processing" → ⏳ Processing.
//   - Footer domain → staking.rndrandigital.com. Nothing else changed.
//
// v3 (vs previous):
//   - New design (same app shell as the dashboard).
//   - New types shown properly: Swap (RND → Swap Wallet USDT),
//     Rank Reward, withdrawal fee details (requested / fee / you receive),
//     package payment breakdown (Deposit / Referral / Swap wallet).
//   - New filters: Swaps, Rank Rewards. Totals include Swaps, Rank
//     Rewards and Withdrawal Fees.
//   - Profile no longer downloads the whole directReferrals list
//     (only teamStructure/level1 for the badge).
//   Unchanged: latest 20 live, "Load older" pages of 20, totals only on button.
// Firebase v10 Modular SDK - Realtime Database
//
// IMPORTANT: Firebase Rules me ".indexOn": ["timestamp"] zaroor lagayein
// (users/$uid/transactions ke andar), warna query poora data download karegi.

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import {
    getDatabase, ref, get, onValue,
    query, orderByChild, limitToLast, endBefore
} from "firebase/database";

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

// ============================================================
// 🔥 SETTINGS
// ============================================================
const PAGE_SIZE = 20;                       // ek baar me kitne transactions
const PROFILE_TTL = 10 * 60 * 1000;         // profile cache 10 min
const SUMMARY_TTL = 10 * 60 * 1000;         // totals cache 10 min

// ============================================================
// 🔥 STATE
// ============================================================
let currentFilter = 'all';
let currentSearch = '';
let currentUid = null;
let unsubscribeListener = null;
let isInitialLoad = true;
let hasMore = true;
let loadingMore = false;
let shellBuilt = false;
let renderQueued = false;
let summaryData = null;
let summaryLoading = false;

const txMap = new Map();                    // id -> transaction
const nameCache = new Map();                // uid -> name
const nameFetching = new Set();
const failedNames = new Set();

const NAME_KEY = 'rnd_name_cache_v1';
try {
    const saved = JSON.parse(sessionStorage.getItem(NAME_KEY) || '{}');
    Object.entries(saved).forEach(([k, v]) => nameCache.set(k, v));
} catch (e) { /* ignore */ }

function persistNames() {
    try { sessionStorage.setItem(NAME_KEY, JSON.stringify(Object.fromEntries(nameCache))); } catch (e) { /* ignore */ }
}

// ============================================================
// 🔥 SMALL UTILITIES
// ============================================================
const $ = (id) => document.getElementById(id);

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function hasNum(v) {
    return v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
}

function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
}

function validUid(uid) {
    return typeof uid === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(uid);
}

function statusOf(t) {
    return String(t.status || '').toLowerCase();
}

// ============================================================
// 🔥 TOAST SYSTEM
// ============================================================
function showToast(message, type = 'success') {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast-custom ${type === 'success' ? 'success' : 'error'}`;
    const icon = document.createElement('i');
    icon.className = 'bi ' + (type === 'success' ? 'bi-check-circle-fill text-success' : 'bi-exclamation-triangle-fill text-danger');
    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = message;
    toast.append(icon, msg);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);
    setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 3500);
}

// ============================================================
// 🔥 SIDEBAR CONTROLS
// ============================================================
const sidebarPanel = $('sidebarPanel');
const sidebarOverlay = $('sidebarOverlay');
const sidebarToggle = $('sidebarToggle');
const sidebarClose = $('sidebarClose');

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
$('bottomMenuBtn')?.addEventListener('click', openSidebar);
window.addEventListener('resize', () => { if (window.innerWidth > 991) closeSidebar(); });
if (sidebarClose) sidebarClose.addEventListener('click', closeSidebar);
if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeSidebar);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSidebar(); });

$('logoutBtnSidebar')?.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
        sessionStorage.clear();
        await signOut(auth);
    } catch (err) {
        console.warn('Logout error:', err);
    }
    window.location.href = 'login.html';
});

// ============================================================
// 🔥 FORMATTING HELPERS
// ============================================================
function formatDate(timestamp) {
    if (!timestamp) return 'N/A';
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return 'N/A';
    return d.toLocaleString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
    });
}

function formatDateShort(timestamp) {
    if (!timestamp) return 'N/A';
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return 'N/A';
    return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

// ============================================================
// 🔥 SMART PENDING DAYS PARSER
// ============================================================
function extractPendingDays(description) {
    if (!description) return null;
    const patterns = [
        /\((\d+)\s+days?\s+pending\)/i,
        /(\d+)\s+days?\s+pending/i,
        /pending\s+for\s+(\d+)\s+days?/i
    ];
    for (const p of patterns) {
        const m = description.match(p);
        if (m) return parseInt(m[1], 10);
    }
    return null;
}

function extractPackageName(description) {
    if (!description) return null;
    const match = description.match(/from\s+(.+?)(?:\s*\(|$)/i);
    if (match) return match[1].trim();
    const match2 = description.match(/^(.+?)\s+pending\s+release/i);
    if (match2) return match2[1].trim();
    return null;
}

// ============================================================
// 🔥 TYPE MAPS
// ============================================================
const NEGATIVE_TYPES = ['withdrawal', 'transfer_sent', 'admin_debit', 'package', 'direct_offer_withdrawal'];
const POSITIVE_TYPES = ['fixed_release', 'deposit', 'transfer_received', 'referral_commission', 'daily_release', 'pending_release', 'admin_credit', 'bonus', 'package_completed', 'rank_reward', 'direct_offer_reward'];

function getTypeIcon(type) {
    const map = {
        deposit: 'bi-arrow-down-circle',
        withdrawal: 'bi-arrow-up-circle',
        package: 'bi-box-seam',
        transfer_sent: 'bi-arrow-up-right',
        transfer_received: 'bi-arrow-down-left',
        referral_commission: 'bi-people',
        daily_release: 'bi-clock-history',
        pending_release: 'bi-clock-history',
        fixed_release: 'bi-safe2',
        admin_credit: 'bi-plus-circle',
        admin_debit: 'bi-dash-circle',
        bonus: 'bi-gift',
        package_completed: 'bi-check-circle',
        swap: 'bi-arrow-repeat',
        rank_reward: 'bi-trophy',
        direct_offer_reward: 'bi-gift',
        direct_offer_withdrawal: 'bi-arrow-up-circle'
    };
    return map[type] || 'bi-receipt';
}

function getTypeClass(type) {
    const map = {
        deposit: 'deposit',
        withdrawal: 'withdraw',
        package: 'package',
        transfer_sent: 'transfer-sent',
        transfer_received: 'transfer-received',
        referral_commission: 'referral',
        daily_release: 'release',
        pending_release: 'release',
        fixed_release: 'release',
        admin_credit: 'admin',
        admin_debit: 'admin',
        bonus: 'bonus',
        package_completed: 'package',
        swap: 'swap',
        rank_reward: 'bonus',
        direct_offer_reward: 'bonus',
        direct_offer_withdrawal: 'withdraw'
    };
    return map[type] || 'neutral';
}

function getTypeLabel(type) {
    const map = {
        deposit: 'Deposit',
        withdrawal: 'Withdrawal',
        package: 'Package Purchase',
        transfer_sent: 'Transfer Sent',
        transfer_received: 'Transfer Received',
        referral_commission: 'Referral Commission',
        daily_release: 'Daily Release',
        pending_release: 'Pending Release',
        fixed_release: 'Fixed Wallet Release',
        admin_credit: 'Admin Credit',
        admin_debit: 'Admin Debit',
        bonus: 'Bonus Credit',
        package_completed: 'Package Completed',
        swap: 'Swap RND → USDT',
        rank_reward: 'Rank Reward',
        direct_offer_reward: 'Direct Offer Reward',
        direct_offer_withdrawal: 'Direct Offer Withdrawal'
    };
    return map[type] || String(type || 'Transaction').replace(/_/g, ' ');
}

function getAmountClass(type) {
    if (NEGATIVE_TYPES.includes(type)) return 'negative';
    if (POSITIVE_TYPES.includes(type)) return 'positive';
    return 'neutral';
}

function getAmountSign(type) {
    if (NEGATIVE_TYPES.includes(type)) return '-';
    if (POSITIVE_TYPES.includes(type)) return '+';
    return '';
}

function getStatusClass(status) {
    if (!status) return 'approved';
    const s = String(status).toLowerCase();
    if (s === 'pending' || s === 'processing') return 'pending';
    if (['approved', 'active', 'completed', 'success'].includes(s)) return 'approved';
    if (s === 'rejected' || s === 'failed') return 'rejected';
    return 'approved';
}

function getStatusLabel(status) {
    if (!status) return 'Completed';
    const s = String(status).toLowerCase();
    const map = {
        pending: '⏳ Pending',
        processing: '⏳ Processing',
        approved: '✅ Approved',
        completed: '✅ Completed',
        active: '🟢 Active',
        rejected: '❌ Rejected',
        failed: '❌ Failed',
        success: '✅ Success'
    };
    return map[s] || String(status);
}

// ============================================================
// 🔥 USER NAMES - sirf zarurat wale users ka naam (poora users node NAHI)
// ============================================================
function getFromUid(t) { return t.fromUser || t.fromUserId || t.senderUid || t.fromUid || null; }
function getToUid(t) { return t.toUserId || t.receiverUid || t.toUid || null; }
function getReferredUid(t) { return t.referredUserId || t.referralUid || null; }

function displayName(uid, storedName) {
    if (storedName) return String(storedName);
    if (!uid) return 'Unknown';
    if (nameCache.has(uid)) return nameCache.get(uid);
    if (failedNames.has(uid)) return 'User';
    return 'Loading...';
}

async function fetchUserName(uid) {
    const fields = ['name', 'username', 'referralCode', 'fullName'];
    for (const f of fields) {
        const snap = await get(ref(db, `users/${uid}/${f}`));
        if (snap.exists() && snap.val()) return String(snap.val());
    }
    return 'User';
}

async function resolveMissingNames() {
    const need = new Set();
    const add = (uid) => {
        if (validUid(uid) && !nameCache.has(uid) && !nameFetching.has(uid) && !failedNames.has(uid)) need.add(uid);
    };

    txMap.forEach((t) => {
        if (t.type === 'transfer_sent' && !t.toName) add(getToUid(t));
        else if (t.type === 'transfer_received' && !t.fromName) add(getFromUid(t));
        else if (t.type === 'referral_commission' && !t.referredName && !t.fromName) add(getReferredUid(t) || getFromUid(t));
    });

    if (need.size === 0) return;
    need.forEach((uid) => nameFetching.add(uid));

    await Promise.all([...need].map(async (uid) => {
        try {
            const name = await fetchUserName(uid);
            nameCache.set(uid, name);
        } catch (err) {
            failedNames.add(uid);
        } finally {
            nameFetching.delete(uid);
        }
    }));

    persistNames();
    scheduleRender();
}

// ============================================================
// 🔥 PROFILE (sidebar) - sirf chhote fields, cache ke saath
// ============================================================
async function loadProfile(uid) {
    const key = `rnd_profile_${uid}`;
    try {
        const cached = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (cached && Date.now() - cached.t < PROFILE_TTL) return cached.data;
    } catch (e) { /* ignore */ }

    const fields = ['name', 'username', 'referralCode', 'totalReferrals'];
    const snaps = await Promise.all(fields.map((f) => get(ref(db, `users/${uid}/${f}`))));
    const data = {};
    fields.forEach((f, i) => { data[f] = snaps[i].exists() ? snaps[i].val() : null; });

    try { data.level1 = (await get(ref(db, `users/${uid}/teamStructure/level1`))).val(); } catch (e) { data.level1 = null; }
    try { sessionStorage.setItem(key, JSON.stringify({ t: Date.now(), data })); } catch (e) { /* ignore */ }
    return data;
}

// ============================================================
// 🔥 TRANSACTIONS - SORTED LIST FROM MAP
// ============================================================
function sortedList() {
    return [...txMap.values()].sort((a, b) => {
        const diff = num(b.timestamp) - num(a.timestamp);
        if (diff !== 0) return diff;
        return String(b.id).localeCompare(String(a.id));
    });
}

function ingestSnapshot(snap) {
    let count = 0;
    snap.forEach((child) => {
        const v = child.val();
        if (v && typeof v === 'object') {
            txMap.set(child.key, { id: child.key, ...v });
            count++;
        }
    });
    return count;
}

function txQuery(uid, extra = []) {
    return query(
        ref(db, `users/${uid}/transactions`),
        orderByChild('timestamp'),
        ...extra,
        limitToLast(PAGE_SIZE)
    );
}

// ============================================================
// 🔥 REAL-TIME LISTENER - sirf latest PAGE_SIZE transactions
// ============================================================
function setupRealTimeListener(uid) {
    if (unsubscribeListener) {
        unsubscribeListener();
        unsubscribeListener = null;
    }

    currentUid = uid;
    txMap.clear();
    hasMore = true;
    isInitialLoad = true;

    unsubscribeListener = onValue(txQuery(uid), (snapshot) => {
        const count = ingestSnapshot(snapshot);

        if (isInitialLoad) {
            hasMore = count >= PAGE_SIZE;
            isInitialLoad = false;
        }

        scheduleRender();
        resolveMissingNames();
    }, (error) => {
        console.error('Listener error:', error);
        showToast('Error loading transactions: ' + error.message, 'error');
        const list = $('txList');
        if (list && txMap.size === 0) {
            list.innerHTML = `<div class="no-transactions"><i class="bi bi-exclamation-triangle"></i><p>Could not load transactions.</p></div>`;
        }
    });
}

// ============================================================
// 🔥 LOAD OLDER (pagination) - sirf agle PAGE_SIZE records
// ============================================================
async function loadMore() {
    if (loadingMore || !hasMore || !currentUid) return;
    loadingMore = true;
    renderLoadMore();

    try {
        const list = sortedList();
        const oldest = list[list.length - 1];
        if (!oldest) {
            hasMore = false;
            return;
        }

        const q = txQuery(currentUid, [endBefore(hasNum(oldest.timestamp) ? Number(oldest.timestamp) : null, oldest.id)]);
        const snap = await get(q);
        const count = ingestSnapshot(snap);
        if (count < PAGE_SIZE) hasMore = false;
    } catch (err) {
        console.error('Load more error:', err);
        showToast('Could not load older transactions: ' + err.message, 'error');
    } finally {
        loadingMore = false;
        scheduleRender();
        resolveMissingNames();
    }
}

// ============================================================
// 🔥 SUMMARY TOTALS - on demand (poori history sirf button dabane par)
// ============================================================
function computeSummary(list) {
    const sumBy = (fn) => list.filter(fn).reduce((s, t) => s + num(t.amount), 0);
    return {
        totalDeposits: sumBy((t) => t.type === 'deposit' && !['pending', 'rejected', 'failed'].includes(statusOf(t))),
        totalWithdrawals: sumBy((t) => t.type === 'withdrawal' && ['approved', 'completed', 'success'].includes(statusOf(t))),
        totalReferralIncome: sumBy((t) => t.type === 'referral_commission'),
        totalRelease: sumBy((t) => t.type === 'daily_release' || t.type === 'pending_release' || t.type === 'fixed_release'),
        totalBonus: sumBy((t) => t.type === 'bonus' || t.type === 'direct_offer_reward'),
        totalRank: sumBy((t) => t.type === 'rank_reward'),
        totalSwapUsdt: list.filter((t) => t.type === 'swap').reduce((s, t) => s + num(t.amountOut ?? t.amount), 0),
        totalFees: list.filter((t) => t.type === 'withdrawal' && !['rejected', 'failed'].includes(statusOf(t))).reduce((s, t) => s + num(t.feeAmount), 0),
        count: list.length
    };
}

function loadSummaryFromCache(uid) {
    try {
        const cached = JSON.parse(sessionStorage.getItem(`rnd_tx_summary_${uid}`) || 'null');
        if (cached && Date.now() - cached.t < SUMMARY_TTL) {
            summaryData = cached.data;
        }
    } catch (e) { /* ignore */ }
}

async function loadSummary() {
    if (summaryLoading || !currentUid) return;
    summaryLoading = true;
    renderSummary();

    try {
        const snap = await get(ref(db, `users/${currentUid}/transactions`));
        const list = [];
        snap.forEach((c) => {
            const v = c.val();
            if (v && typeof v === 'object') list.push(v);
        });
        summaryData = computeSummary(list);
        try {
            sessionStorage.setItem(`rnd_tx_summary_${currentUid}`, JSON.stringify({ t: Date.now(), data: summaryData }));
        } catch (e) { /* ignore */ }
    } catch (err) {
        console.error('Summary error:', err);
        showToast('Could not calculate totals: ' + err.message, 'error');
    } finally {
        summaryLoading = false;
        renderSummary();
    }
}

function renderSummary() {
    const wrap = $('summaryWrap');
    if (!wrap) return;

    if (!summaryData) {
        wrap.innerHTML = `
          <div class="tx-sum-empty">
            <div><b><i class="bi bi-calculator"></i> All-time totals</b><span>Deposits, withdrawals, referral income, releases, swaps and rewards. Loads your full history once.</span></div>
            <button class="btn-outline-custom" id="loadSummaryBtn" ${summaryLoading ? 'disabled' : ''}>${summaryLoading ? '<span class="spinner-border spinner-border-sm"></span> Calculating...' : '<i class="bi bi-bar-chart"></i> Show Totals'}</button>
          </div>`;
        return;
    }

    const s = summaryData;
    const box = (val, label, c) => `<div class="tx-sum"><div class="n" style="color:${c}">${val}</div><div class="l">${label}</div></div>`;
    wrap.innerHTML = `
      <div class="tx-sum-grid">
        ${box('$' + s.totalDeposits.toFixed(2), 'Total deposits', 'var(--rnd-green)')}
        ${box(s.totalWithdrawals.toFixed(2), 'Withdrawn (approved)', 'var(--rnd-gold)')}
        ${box('$' + s.totalReferralIncome.toFixed(2), 'Referral income', 'var(--rnd-violet)')}
        ${box(s.totalRelease.toFixed(2) + ' RND', 'Released (daily + pending + fixed)', 'var(--rnd-blue)')}
        ${box('$' + num(s.totalSwapUsdt).toFixed(2), 'Swapped to Swap Wallet', 'var(--rnd-cyan)')}
        ${box('$' + (num(s.totalRank) + num(s.totalBonus)).toFixed(2), 'Rank rewards + bonus', 'var(--rnd-pink)')}
        ${box(num(s.totalFees).toFixed(2), 'Withdrawal fees', 'var(--rnd-red)')}
        ${box(String(s.count), 'Total transactions', 'var(--rnd-text)')}
      </div>
      <div class="tx-sum-foot"><button class="btn-outline-custom btn-sm" id="loadSummaryBtn" ${summaryLoading ? 'disabled' : ''}><i class="bi bi-arrow-clockwise"></i> ${summaryLoading ? 'Refreshing...' : 'Refresh Totals'}</button></div>`;
}

// ============================================================
// 🔥 FILTER + SEARCH
// ============================================================
function matchesFilter(t, filter) {
    switch (filter) {
        case 'all': return true;
        case 'deposit': return t.type === 'deposit';
        case 'withdrawal': return t.type === 'withdrawal';
        case 'package': return t.type === 'package' || t.type === 'package_completed';
        case 'transfer': return t.type === 'transfer_sent' || t.type === 'transfer_received';
        case 'referral': return t.type === 'referral_commission';
        case 'release': return t.type === 'daily_release' || t.type === 'pending_release' || t.type === 'fixed_release';
        case 'bonus': return t.type === 'bonus' || t.type === 'direct_offer_reward';
        case 'swap': return t.type === 'swap';
        case 'rank': return t.type === 'rank_reward';
        case 'admin': return t.type === 'admin_credit' || t.type === 'admin_debit';
        default: return true;
    }
}

function matchesSearch(t, q) {
    const fromUid = getFromUid(t);
    const toUid = getToUid(t);
    const refUid = getReferredUid(t);

    const searchable = [
        t.type, t.description, t.planName, t.packageName,
        t.fromName || nameCache.get(fromUid),
        t.toName || nameCache.get(toUid),
        t.referredName || nameCache.get(refUid),
        t.status, t.currency, t.txHash, t.walletAddress,
        t.remark, t.reason, t.bonusName, t.id,
        t.fromUser, t.fromUid, t.toUid
    ].filter(Boolean).join(' ').toLowerCase();

    const amountStr = String(t.amount ?? '');
    const dateStr = t.timestamp ? new Date(t.timestamp).toLocaleDateString('en-IN') : '';

    return searchable.includes(q) || amountStr.includes(q) || dateStr.includes(q);
}

// ============================================================
// 🔥 RENDER ONE ROW
// ============================================================
function renderRow(t) {
    const icon = getTypeIcon(t.type);
    const iconClass = getTypeClass(t.type);
    const label = getTypeLabel(t.type);
    const amountClass = getAmountClass(t.type);
    const sign = getAmountSign(t.type);
    const statusClass = getStatusClass(t.status);
    const statusLabel = getStatusLabel(t.status);

    let extraHtml = '';
    let description = t.description ? String(t.description) : '';
    const packageName = t.packageName || t.planName || '';

    if (t.type === 'pending_release') {
        let pendingDays = hasNum(t.pendingDays) && Number(t.pendingDays) > 0 ? Number(t.pendingDays)
            : (hasNum(t.days) && Number(t.days) > 0 ? Number(t.days) : null);
        if (pendingDays === null) pendingDays = extractPendingDays(description);

        const pkg = packageName || extractPackageName(description) || 'Package';
        const daysHtml = pendingDays !== null && pendingDays > 0
            ? `| Pending: ${pendingDays} day${pendingDays > 1 ? 's' : ''}` : '';

        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-clock-history"></i>
                ${esc(pkg)}
                ${daysHtml}
                ${hasNum(t.totalReleased) ? `| Released: ${Number(t.totalReleased).toFixed(2)} RND` : ''}
            </div>`;

        if (!description || description === 'Pending Release') {
            description = pendingDays !== null && pendingDays > 0
                ? `Pending release for ${pendingDays} day${pendingDays > 1 ? 's' : ''}`
                : 'Pending release';
        }
    }
    else if (t.type === 'daily_release') {
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-clock-history"></i>
                ${esc(packageName || 'Package')}
                ${hasNum(t.remainingRND) ? `| Remaining: ${Number(t.remainingRND).toFixed(2)} RND` : ''}
                ${hasNum(t.totalReleased) ? `| Total Released: ${Number(t.totalReleased).toFixed(2)} RND` : ''}
            </div>`;
        if (!description) description = 'Daily release from ' + (packageName || 'package');
    }
    else if (t.type === 'package' || t.type === 'package_completed') {
        const pkgName = t.planName || t.packageName || 'Package';
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-box-seam"></i>
                ${esc(pkgName)}
                ${hasNum(t.totalRND) && Number(t.totalRND) ? `| Total: ${Number(t.totalRND).toFixed(2)} RND` : ''}
                ${hasNum(t.dailyRelease) && Number(t.dailyRelease) ? `| Daily: ${Number(t.dailyRelease).toFixed(4)} RND` : ''}
                ${t.releaseType === 'fixed' && t.releaseMode === 'admin' ? '| All RND → Fixed Wallet' : ''}
                ${hasNum(t.rndReceived) && !hasNum(t.totalRND) ? `| Total: ${Number(t.rndReceived).toFixed(2)} RND` : ''}
                ${t.completedDate ? `| Completed: ${esc(formatDateShort(t.completedDate))}` : ''}
            </div>
            ${(hasNum(t.depositWalletPaid) || hasNum(t.swapWalletPaid) || hasNum(t.referralWalletPaid)) ? `
            <div class="pay-chips">
              ${num(t.depositWalletPaid) > 0 ? `<span class="pc dep">Deposit $${num(t.depositWalletPaid).toFixed(2)}</span>` : ''}
              ${num(t.referralWalletPaid) > 0 ? `<span class="pc ref">Referral $${num(t.referralWalletPaid).toFixed(2)}</span>` : ''}
              ${num(t.swapWalletPaid) > 0 ? `<span class="pc swp">Swap $${num(t.swapWalletPaid).toFixed(2)}</span>` : ''}
            </div>` : ''}`;
        if (!description) description = `${pkgName} purchase`;
    }
    else if (t.type === 'deposit') {
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-wallet2"></i> ${t.walletAddress ? esc(String(t.walletAddress).substring(0, 16)) + '...' : 'Wallet'}
                ${t.txHash ? `| TX: <span style="font-family:monospace;font-size:0.6rem;color:#60a5fa;">${esc(String(t.txHash).substring(0, 14))}...</span>` : ''}
            </div>`;
        if (!description) description = 'Deposit via ' + (t.currency || 'USDT');
    }
    else if (t.type === 'withdrawal') {
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-wallet2"></i> ${t.walletAddress ? esc(String(t.walletAddress).substring(0, 16)) + '...' : 'External Wallet'}
                ${t.network ? `| Network: ${esc(t.network)}` : ''}
                ${t.txHash ? `| TX: <span style="font-family:monospace;font-size:0.6rem;color:#60a5fa;">${esc(String(t.txHash).substring(0, 14))}...</span>` : ''}
            </div>
            ${hasNum(t.netAmount) ? `
            <div class="fee-line">From ${esc(t.walletType === 'swapWallet' ? 'Swap Wallet' : t.walletType === 'referralWallet' ? 'Referral Wallet' : t.walletType === 'rndWallet' ? 'RND Wallet' : 'wallet')}
              • Fee ${esc(String(t.feePercentage ?? ''))}% (${num(t.feeAmount).toFixed(t.currency === 'RND' ? 4 : 2)})
              • <b>You receive ${num(t.netAmount).toFixed(t.currency === 'RND' ? 4 : 2)} ${esc(t.currency || '')}</b></div>` : ''}
            ${t.refunded ? `<div class="fee-line ok">↩ Refunded ${num(t.refundedAmount).toFixed(t.currency === 'RND' ? 4 : 2)} ${esc(t.currency || '')}</div>` : ''}`;
        if (!description) description = 'Withdrawal request';
    }
    else if (t.type === 'transfer_sent' || t.type === 'transfer_received') {
        const sent = t.type === 'transfer_sent';
        const otherName = sent ? displayName(getToUid(t), t.toName) : displayName(getFromUid(t), t.fromName);
        const action = sent ? 'To' : 'From';
        const emoji = sent ? '↗️' : '↙️';
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-person"></i> ${action}: <span class="name">${esc(otherName)}</span>
                ${sent ? ' (sent)' : ' (received)'}
            </div>`;
        if (!description) description = `${emoji} ${action} ${otherName}`;
    }
    else if (t.type === 'referral_commission') {
        const refName = t.referredName || t.fromName || displayName(getReferredUid(t) || getFromUid(t), null);
        const level = t.level || t.referralLevel || '';
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-people"></i>
                Level ${level ? esc(level) + ' | ' : ''}
                From: <span class="name">${esc(refName)}</span>
                ${t.packageName ? `| Package: ${esc(t.packageName)}` : (num(t.packageAmount) > 0 ? `| Package: $${num(t.packageAmount).toFixed(2)}` : '')}
                ${hasNum(t.percent) ? `| ${esc(String(t.percent))}%` : ''}
            </div>
            ${num(t.lapsedAmount) > 0 ? `<div class="fee-line warn">Full $${num(t.fullAmount).toFixed(2)} • <b>Lapsed $${num(t.lapsedAmount).toFixed(2)}</b> (earning limit reached)</div>` : ''}`;
        if (!description) description = `Level ${level || 1} referral commission`;
    }
    else if (t.type === 'swap') {
        const inAmt = num(t.amountIn);
        const outAmt = num(t.amountOut ?? t.amount);
        const dest = t.to === 'swapWallet' ? 'Swap Wallet' : t.to === 'depositWallet' ? 'Deposit Wallet' : t.to === 'referralWallet' ? 'Referral Wallet' : 'wallet';
        extraHtml = `
            <div class="swap-line"><span class="neg">−${inAmt.toFixed(4)} RND</span><i class="bi bi-arrow-right"></i><span class="pos">+${outAmt.toFixed(2)} USDT</span><span class="to">to ${esc(dest)}</span></div>
            ${hasNum(t.swapRate || t.liveRate) ? `<div class="sub-detail">Rate $${num(t.swapRate || t.liveRate).toFixed(4)} / RND${t.rateSource === 'fallback' ? ' (admin rate)' : ''}</div>` : ''}`;
        if (!description) description = 'RND swapped to USDT';
    }
    else if (t.type === 'fixed_release') {
        extraHtml = `<div class="swap-line"><span class="neg">Fixed Wallet</span><i class="bi bi-arrow-right"></i><span class="pos">RND Wallet</span><span class="to">${esc(packageName || 'Fixed package')}</span></div>`;
        if (!description) description = 'Released from your Fixed Wallet';
    }
    else if (t.type === 'rank_reward') {
        const sub = t.subType === 'diamond_royalty' ? `Diamond Royalty${t.month ? ' • ' + esc(t.month) : ''}`
            : t.subType === 'held_release' ? `${esc(t.rank || 'Rank')} • released from hold`
            : `${esc(t.rank || 'Rank')}`;
        extraHtml = `<div class="sub-detail"><i class="bi ${t.subType === 'diamond_royalty' ? 'bi-gem' : 'bi-trophy'}"></i> ${sub} • credited to Deposit Wallet</div>
            ${num(t.heldAmount) > 0 ? `<div class="fee-line warn">Full reward $${num(t.fullAmount).toFixed(2)} • <b>On Hold $${num(t.heldAmount).toFixed(2)}</b> (earning limit) — paid after your next package</div>` : ''}`;
        if (!description) description = `${t.rank || 'Rank'} reward`;
    }
    else if (t.type === 'bonus') {
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-gift"></i>
                ${esc(t.bonusName || 'Bonus')}
                ${t.description && t.description !== description ? `| ${esc(t.description)}` : ''}
            </div>`;
        if (!description) description = t.bonusName || 'Bonus credit';
    }
    else if (t.type === 'admin_credit' || t.type === 'admin_debit') {
        const action = t.type === 'admin_credit' ? 'Credit' : 'Debit';
        extraHtml = `
            <div class="sub-detail">
                <i class="bi bi-shield"></i>
                ${action} ${esc(t.reason || '')}
                ${t.remark ? `| Remark: ${esc(t.remark)}` : ''}
            </div>`;
        if (!description) description = `Admin ${action}`;
    }

    const refNum = t.id ? String(t.id).substring(0, 10) : 'N/A';
    const currency = t.type === 'swap' ? 'USDT' : (t.currency || 'USDT');
    const shownAmount = t.type === 'swap' ? num(t.amountOut ?? t.amount) : (t.type === 'withdrawal' ? num(t.requestedAmount ?? t.amount) : num(t.amount));
    const amountDisplay = shownAmount.toFixed(currency === 'RND' ? 4 : 2);

    return `
        <div class="tx-row">
            <div class="type-icon ${iconClass}"><i class="bi ${icon}"></i></div>
            <div class="info">
                <div class="tx-title">${esc(label)}</div>
                <div class="sub-detail">${esc(description)}</div>
                ${extraHtml}
                <div class="from-to"><i class="bi bi-clock"></i> ${esc(formatDate(t.timestamp))}${t.packageId ? ` • ID: ${esc(String(t.packageId).substring(0, 12))}…` : ''}</div>
            </div>
            <div class="amount-section">
                <div class="amount ${t.type === 'swap' ? 'positive' : amountClass}">${t.type === 'swap' ? '+' : sign}${amountDisplay} ${esc(currency)}</div>
                <div class="status ${statusClass}">${esc(statusLabel)}</div>
                <div class="date">#${esc(refNum)}</div>
            </div>
        </div>`;
}

// ============================================================
// 🔥 PAGE SHELL (ek baar banta hai - search box ka focus nahi jaata)
// ============================================================
function buildShell() {
    const container = $('transactionsContent');
    if (!container) return;

    const filters = [
        ['all', 'bi-list', 'All'],
        ['deposit', 'bi-arrow-down-circle', 'Deposits'],
        ['withdrawal', 'bi-arrow-up-circle', 'Withdrawals'],
        ['package', 'bi-box-seam', 'Packages'],
        ['release', 'bi-clock-history', 'Releases'],
        ['referral', 'bi-people', 'Referrals'],
        ['transfer', 'bi-arrow-left-right', 'Transfers'],
        ['swap', 'bi-arrow-repeat', 'Swaps'],
        ['rank', 'bi-trophy', 'Rank Rewards'],
        ['admin', 'bi-shield', 'Admin'],
        ['bonus', 'bi-gift', 'Bonus']
    ];

    container.innerHTML = `
        <div class="tx-toolbar">
            <div class="tx-search"><i class="bi bi-search"></i><input type="text" class="form-control-custom" id="searchInput" placeholder="Search amount, type, name, hash..." autocomplete="off" /></div>
            <span class="tx-count" id="txCount">0 transactions</span>
            <button class="btn-outline-custom btn-sm" id="printBtn" type="button"><i class="bi bi-printer"></i> Print / PDF</button>
        </div>

        <section class="section" id="summaryWrap"></section>

        <section class="section">
            <div class="filter-buttons" id="filterButtons">
                ${filters.map(([key, icon, text]) => `
                    <button class="filter-btn ${key === currentFilter ? 'active' : ''}" data-filter="${key}">
                        <i class="bi ${icon}"></i> ${text}
                    </button>`).join('')}
            </div>
            <div class="card-glass tx-list" id="txList">
                <div class="no-transactions"><i class="bi bi-hourglass-split"></i><p>Loading transactions...</p></div>
            </div>
            <div class="center-row" id="loadMoreWrap"></div>
        </section>
    `;

    // Events (delegation - ek hi baar attach hote hain)
    $('filterButtons').addEventListener('click', (e) => {
        const btn = e.target.closest('.filter-btn');
        if (!btn) return;
        currentFilter = btn.dataset.filter || 'all';
        scheduleRender();
    });

    let debounceTimer;
    $('searchInput').addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        const value = e.target.value;
        debounceTimer = setTimeout(() => {
            currentSearch = value;
            scheduleRender();
        }, 250);
    });

    $('loadMoreWrap').addEventListener('click', (e) => {
        if (e.target.closest('#loadMoreBtn')) loadMore();
    });

    $('summaryWrap').addEventListener('click', (e) => {
        if (e.target.closest('#loadSummaryBtn')) loadSummary();
    });

    $('printBtn').addEventListener('click', () => window.print());

    shellBuilt = true;
    renderSummary();
}

// ============================================================
// 🔥 RENDER (sirf list, buttons aur count update hote hain)
// ============================================================
function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        renderTransactions();
    });
}

function renderLoadMore() {
    const wrap = $('loadMoreWrap');
    if (!wrap) return;

    if (hasMore) {
        wrap.innerHTML = `
            <button class="btn-outline-custom" id="loadMoreBtn" ${loadingMore ? 'disabled' : ''}>
                <i class="bi bi-arrow-down-circle"></i> ${loadingMore ? 'Loading...' : 'Load older transactions'}
            </button>`;
    } else {
        wrap.innerHTML = txMap.size > 0
            ? `<p class="all-loaded"><i class="bi bi-check2-all"></i> All transactions loaded</p>`
            : '';
    }
}

function renderTransactions() {
    if (!shellBuilt) return;

    const all = sortedList();
    let filtered = all.filter((t) => matchesFilter(t, currentFilter));

    const q = (currentSearch || '').toLowerCase().trim();
    if (q) filtered = filtered.filter((t) => matchesSearch(t, q));

    // filter buttons active state
    document.querySelectorAll('#filterButtons .filter-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.filter === currentFilter);
    });

    // count
    setText('txCount', `${all.length}${hasMore ? '+' : ''} transactions`);

    // list
    const list = $('txList');
    if (!list) return;

    if (filtered.length === 0) {
        const filterText = currentFilter === 'all' ? '' : currentFilter + ' ';
        const hint = hasMore
            ? `<p class="hint">Not found in your latest ${all.length} transactions. Press "Load older transactions" to search older ones.</p>`
            : `<p class="hint">${all.length} total transactions available</p>`;
        list.innerHTML = `
            <div class="no-transactions">
                <i class="bi bi-inbox"></i>
                <p>No ${esc(filterText)}transactions found.</p>
                ${hint}
            </div>`;
    } else {
        list.innerHTML = filtered.map(renderRow).join('');
    }

    renderLoadMore();
}

// ============================================================
// 🔥 MAIN - AUTH STATE
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = 'login.html';
        return;
    }

    try {
        const profile = await loadProfile(user.uid);

        const name = profile.name || profile.username || 'User';
        const username = String(profile.username || profile.referralCode || 'USER');

        setText('sidebarName', name);
        setText('sidebarUserId', 'ID: ' + user.uid);
        setText('sidebarAvatar', String(name).charAt(0).toUpperCase());

        const badge = $('referralBadge');
        if (badge) badge.textContent = profile.level1 ?? profile.totalReferrals ?? 0;

        currentUid = user.uid;
        loadSummaryFromCache(user.uid);
        buildShell();
        setupRealTimeListener(user.uid);

    } catch (error) {
        console.error('Error loading page:', error);
        const content = $('transactionsContent');
        if (content) {
            content.innerHTML = `
                <div class="state-box">
                    <i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>
                    <h4>Error Loading Page</h4>
                    <p>${esc(error.message || 'Please check your internet connection.')}</p>
                    <button class="btn-primary-custom" id="reloadBtn"><i class="bi bi-arrow-clockwise"></i> Refresh</button>
                </div>`;
            $('reloadBtn')?.addEventListener('click', () => location.reload());
        }
        showToast('Error loading transactions: ' + (error.message || 'Unknown error'), 'error');
    }
});

// ============================================================
// 🔥 CLEANUP
// ============================================================
window.addEventListener('pagehide', () => {
    if (unsubscribeListener) {
        unsubscribeListener();
        unsubscribeListener = null;
    }
});

console.log('✅ Transactions page loaded (OPTIMIZED - paginated, low bandwidth)');
// Connection indicator in the top bar
onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});

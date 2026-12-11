// ============================================================
// INVOICE.JS — v4 (11 Dec 2026) — Package Statement & Invoices
// ------------------------------------------------------------
// v4: Fixed packages (6M / 12M Fixed) shown as "Fixed Wallet" — no daily
//     release line, "Matures" date instead of a release timeline (no
//     schedule shown). Brand domain → staking.rndrandigital.com.
// v3 changes (vs old invoice.js):
//   [COST]     Reads users/{uid}/packages + a few small fields only
//              (old code downloaded the whole user node incl. all
//              transactions and history).
//   [SECURITY] Every value from the database is escaped (old code put
//              name / plan name / email straight into innerHTML).
//   [FIX]      Refunded / failed / cancelled packages are shown with their
//              real status and NOT counted in the totals.
//   [FIX]      Remaining RND falls back to total − released if missing.
//   [NEW]      Payment breakdown (Deposit / Referral / Swap wallet).
//   [NEW]      Filter (All / Active / Completed), newest first.
//   [NEW]      Print / PDF of the full statement OR of one package invoice.
//   Invoice numbers are unchanged (same formula as before) so numbers a
//   user already saved still match.
// This page is READ-ONLY. It never writes to the database.
// ============================================================
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue } from "firebase/database";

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

const FIELDS = ['name', 'username', 'email', 'referralCode', 'createdAt', 'registrationDate', 'joinDate', 'banned', 'teamStructure', 'totalReferrals'];
const COUNTED = ['active', 'completed'];
const DAY = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
let state = { uid: '', user: {}, list: [], filter: 'all' };

// ============================================================
// Helpers
// ============================================================
function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const usd = (v) => '$' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rnd = (v, d = 2) => num(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

function toTime(v) {
    if (!v) return 0;
    if (typeof v === 'number') return v;
    const s = String(v);
    const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T00:00:00+05:30').getTime() : new Date(s).getTime();
    return Number.isFinite(t) ? t : 0;
}
function fDate(v) {
    const t = toTime(v);
    return t ? new Date(t).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—';
}
function fDateTime(v) {
    const t = toTime(v);
    return t ? new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '—';
}

function showToast(message, type = 'success') {
    const c = $('toastContainer');
    if (!c) return;
    const t = document.createElement('div');
    t.className = `toast-custom ${type === 'success' ? 'success' : 'error'}`;
    const i = document.createElement('i');
    i.className = 'bi ' + (type === 'success' ? 'bi-check-circle-fill text-success' : 'bi-exclamation-triangle-fill text-danger');
    const s = document.createElement('span');
    s.className = 'toast-msg';
    s.textContent = message;
    t.append(i, s);
    c.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, 4000);
}

// Same formula as the old page → existing invoice numbers stay the same
function invoiceNumber(pkg, uid, index) {
    if (pkg && pkg.invoiceNumber) return String(pkg.invoiceNumber);
    const shortId = (uid || 'USER').substring(0, 8).toUpperCase();
    return `INV-${shortId}-${String(index + 1).padStart(4, '0')}`;
}

const STATUS = {
    active: { label: 'Active', cls: 'active', icon: 'bi-clock' },
    completed: { label: 'Completed', cls: 'completed', icon: 'bi-check-circle' },
    refunded: { label: 'Refunded', cls: 'muted', icon: 'bi-arrow-counterclockwise' },
    cancelled: { label: 'Cancelled', cls: 'muted', icon: 'bi-x-circle' },
    failed: { label: 'Failed', cls: 'muted', icon: 'bi-x-circle' }
};

const METHOD_LABEL = {
    deposit: '100% Deposit Wallet',
    referral: '100% Referral Wallet',
    swap_deposit: '50% Swap + 50% Deposit',
    swap_referral: '50% Swap + 50% Referral'
};

// Normalise one package record
function normalise(key, p, index, uid) {
    const status = String(p.status || 'active').toLowerCase();
    const st = p.refunded === true ? 'refunded' : status;
    const amount = num(p.totalAmount ?? p.usdtAmount);
    const totalRND = num(p.totalRND);
    const releasedRND = num(p.releasedRND);
    const remainingRND = p.remainingRND !== undefined && p.remainingRND !== null
        ? Math.max(0, num(p.remainingRND))
        : Math.max(0, totalRND - releasedRND);
    const planDays = num(p.planDays);
    const start = toTime(p.purchaseDate || p.timestamp);
    const end = start && planDays ? start + planDays * DAY : 0;
    const completed = p.completedDate || p.completedAt || p.completionDate || (st === 'completed' ? end : 0);
    const now = Date.now();
    const daysPassed = start ? Math.max(0, Math.floor((now - start) / DAY)) : 0;
    const daysLeft = st === 'active' && end ? Math.max(0, Math.ceil((end - now) / DAY)) : 0;
    const progress = totalRND > 0 ? Math.min(100, (releasedRND / totalRND) * 100) : (st === 'completed' ? 100 : 0);
    return {
        key, index, st, amount, totalRND, releasedRND, remainingRND, planDays, start, end, completed,
        daysPassed, daysLeft, progress,
        planName: typeof p.planName === 'string' ? p.planName : 'Staking Package',
        dailyRelease: num(p.dailyRelease),
        fixed: p.releaseType === 'fixed',
        fixedWallet: p.releaseType === 'fixed' && p.releaseMode === 'admin',
        bonusPercent: num(p.bonusPercent),
        rate: num(p.rndPriceAtTime),
        txId: p.txId ? String(p.txId) : '',
        method: p.paymentMethod ? (METHOD_LABEL[p.paymentMethod] || String(p.paymentMethod)) : '',
        paid: {
            depositWallet: num(p.depositWalletPaid),
            referralWallet: num(p.referralWalletPaid),
            swapWallet: num(p.swapWalletPaid)
        },
        invoice: invoiceNumber(p, uid, index)
    };
}

function totals(list) {
    const t = { count: list.length, invested: 0, totalRND: 0, released: 0, locked: 0, active: 0, completed: 0 };
    for (const p of list) {
        if (!COUNTED.includes(p.st)) continue;
        t.invested += p.amount;
        t.totalRND += p.totalRND;
        t.released += p.releasedRND;
        t.locked += p.remainingRND;
        if (p.st === 'active') t.active++; else t.completed++;
    }
    t.pct = t.totalRND > 0 ? (t.released / t.totalRND) * 100 : 0;
    return t;
}

// ============================================================
// Render
// ============================================================
function packageCard(p) {
    const s = STATUS[p.st] || { label: p.st, cls: 'muted', icon: 'bi-dash-circle' };
    const paidRows = [['depositWallet', 'Deposit Wallet'], ['referralWallet', 'Referral Wallet'], ['swapWallet', 'Swap Wallet']]
        .filter(([w]) => p.paid[w] > 0)
        .map(([w, l]) => `<div class="pay-row"><span>${l}</span><b>${usd(p.paid[w])}</b></div>`).join('');
    const endLabel = p.st === 'active' ? 'End Date' : (p.st === 'completed' ? 'Completed' : 'End Date');
    const endVal = p.st === 'completed' ? fDate(p.completed) : fDate(p.end);
    const timeline = p.fixed && p.st === 'active'
        ? (p.daysLeft > 0 ? `Matures in ${p.daysLeft} day${p.daysLeft > 1 ? 's' : ''}` : 'Matured')
        : p.st === 'active'
        ? (p.daysLeft === 0 ? 'Completing today' : `${p.daysLeft} day${p.daysLeft > 1 ? 's' : ''} remaining`)
        : (p.st === 'completed' ? 'All RND released' : s.label);

    return `
    <article class="inv-pkg card-glass" data-key="${esc(p.key)}" data-status="${esc(p.st)}">
        <div class="inv-pkg-head">
            <div class="inv-pkg-title">
                <h3>${esc(p.planName)}</h3>
                <div class="inv-tags">
                    <span class="st-badge ${s.cls}"><i class="bi ${s.icon}"></i>${esc(s.label)}</span>
                    <span class="inv-no"><i class="bi bi-receipt"></i>${esc(p.invoice)}</span>
                </div>
            </div>
            <div class="inv-pkg-amt">${usd(p.amount)}<small>${rnd(p.totalRND)} RND</small></div>
        </div>

        <div class="inv-progress" role="progressbar" aria-valuenow="${p.progress.toFixed(0)}" aria-valuemin="0" aria-valuemax="100">
            <div class="bar"><span style="width:${p.progress.toFixed(2)}%"></span></div>
            <div class="bar-meta"><span>${p.progress.toFixed(1)}% released</span><span>${esc(timeline)}</span></div>
        </div>

        <div class="inv-details">
            <div><span>Released</span><b class="c-gold">${rnd(p.releasedRND, 4)}</b></div>
            <div><span>Remaining</span><b class="c-purple">${rnd(p.remainingRND, 4)}</b></div>
            ${p.fixed ? `<div><span>Release</span><b class="c-green">${p.fixedWallet ? 'Fixed Wallet' : 'On maturity day'}</b></div>` : `<div><span>Daily Release</span><b class="c-green">${rnd(p.dailyRelease, 4)}</b></div>`}
            <div><span>Bonus</span><b>${p.bonusPercent}%</b></div>
            <div><span>Start Date</span><b>${fDate(p.start)}</b></div>
            <div><span>${p.fixed && p.st === 'active' ? 'Maturity Date' : endLabel}</span><b>${endVal}</b></div>
            <div><span>Plan</span><b>${p.planDays || '—'} days</b></div>
            <div><span>RND Rate</span><b>${p.rate ? '$' + p.rate.toFixed(4) : '—'}</b></div>
        </div>

        <div class="inv-foot">
            <div class="inv-pay">
                <div class="pay-title">Payment${p.method ? ' · ' + esc(p.method) : ''}</div>
                ${paidRows || '<div class="pay-row"><span>Paid from wallet</span><b>' + usd(p.amount) + '</b></div>'}
                <div class="pay-row muted"><span>Package ID</span><code>${esc(p.key)}</code></div>
            </div>
            <button type="button" class="btn-outline-custom inv-print-one" data-print="${esc(p.key)}"><i class="bi bi-printer"></i> Invoice PDF</button>
        </div>
    </article>`;
}

function renderList() {
    const box = $('invPackages');
    if (!box) return;
    const f = state.filter;
    const list = state.list.filter((p) => f === 'all' || (f === 'other' ? !COUNTED.includes(p.st) : p.st === f));
    box.innerHTML = list.length
        ? list.map(packageCard).join('')
        : `<div class="card-glass state-box"><i class="bi bi-inbox"></i><p class="text-muted">No packages in this filter.</p></div>`;
    document.querySelectorAll('.inv-filter button').forEach((b) => {
        const on = b.dataset.filter === f;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    box.querySelectorAll('[data-print]').forEach((b) => b.addEventListener('click', () => printOne(b.dataset.print)));
}

function render() {
    const u = state.user;
    const t = totals(state.list);
    const name = u.name || 'User';
    const memberSince = u.createdAt || u.registrationDate || u.joinDate;
    const hasOther = state.list.some((p) => !COUNTED.includes(p.st));

    $('invoiceContent').innerHTML = `
    <section class="inv-statement card-glass" id="invStatement">
        <div class="inv-brand-row">
            <div class="inv-brand"><span class="logo">R</span><div><b>RND Staking</b><small>staking.rndrandigital.com</small></div></div>
            <div class="inv-doc"><b><span class="t-all">Package Statement</span><span class="t-one">Package Invoice</span></b><small>Generated ${esc(fDateTime(Date.now()))}</small></div>
        </div>
        <div class="inv-holder">
            <div><span>Account Holder</span><b>${esc(name)}</b></div>
            <div><span>User ID</span><code>${esc(state.uid)}</code></div>
            <div><span>Email</span><b>${esc(u.email || '—')}</b></div>
            <div><span>Member Since</span><b>${esc(fDate(memberSince))}</b></div>
        </div>
        <div class="inv-summary">
            <div><span>Total Invested</span><b class="c-green">${usd(t.invested)}</b></div>
            <div><span>Total RND</span><b class="c-blue">${rnd(t.totalRND)}</b></div>
            <div><span>Released</span><b class="c-gold">${rnd(t.released)}</b></div>
            <div><span>Locked</span><b class="c-purple">${rnd(t.locked)}</b></div>
            <div><span>Active / Completed</span><b>${t.active} / ${t.completed}</b></div>
            <div><span>Released %</span><b>${t.pct.toFixed(1)}%</b></div>
        </div>
        <p class="inv-note">Totals include only active and completed packages. Daily plans release a fixed amount of RND every day (total RND ÷ plan days), starting the day after purchase. Fixed plans keep their RND in the Fixed Wallet.</p>
    </section>

    <div class="inv-toolbar no-print">
        <div class="inv-filter" role="group" aria-label="Filter packages">
            <button type="button" data-filter="all">All <span>${state.list.length}</span></button>
            <button type="button" data-filter="active">Active <span>${t.active}</span></button>
            <button type="button" data-filter="completed">Completed <span>${t.completed}</span></button>
            ${hasOther ? `<button type="button" data-filter="other">Other <span>${state.list.filter((p) => !COUNTED.includes(p.st)).length}</span></button>` : ''}
        </div>
        <button type="button" class="btn-primary-custom" id="printAllBtn"><i class="bi bi-printer"></i> Print Statement / PDF</button>
    </div>

    <section class="inv-list" id="invPackages"></section>`;

    document.querySelectorAll('.inv-filter button').forEach((b) => b.addEventListener('click', () => { state.filter = b.dataset.filter; renderList(); }));
    $('printAllBtn').addEventListener('click', () => {
        state.filter = 'all';
        renderList();
        document.body.classList.remove('print-one');
        window.print();
    });
    renderList();
}

function printOne(key) {
    if (!state.list.some((p) => p.key === key)) return;
    if (state.filter !== 'all') { state.filter = 'all'; renderList(); }
    document.querySelectorAll('.inv-pkg').forEach((el) => el.classList.toggle('print-target', el.dataset.key === key));
    document.body.classList.add('print-one');
    window.print();
}
window.addEventListener('afterprint', () => {
    document.body.classList.remove('print-one');
    document.querySelectorAll('.print-target').forEach((el) => el.classList.remove('print-target'));
});

function renderEmpty() {
    $('invoiceContent').innerHTML = `
    <div class="card-glass state-box">
        <i class="bi bi-box-seam"></i>
        <h4>No packages yet</h4>
        <p class="text-muted">Your package invoices will appear here after your first purchase.</p>
        <a href="buy-package.html" class="btn-primary-custom"><i class="bi bi-plus-circle"></i> Buy Your First Package</a>
    </div>`;
}

function fillSidebar() {
    const u = state.user;
    const name = u.name || 'User';
    if ($('sidebarName')) $('sidebarName').textContent = name;
    if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + state.uid;
    if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(name).trim().charAt(0) || 'U').toUpperCase();
    const badge = $('referralBadge');
    if (badge) badge.textContent = num((u.teamStructure || {}).level1) || num(u.totalReferrals);
}

// ============================================================
// Init
// ============================================================
let started = false;
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.replace('login.html'); return; }
    if (started) return;
    started = true;
    state.uid = user.uid;
    try {
        const [pkgSnap, ...snaps] = await Promise.all([
            get(ref(db, `users/${user.uid}/packages`)),
            ...FIELDS.map((f) => get(ref(db, `users/${user.uid}/${f}`)))
        ]);
        if (!snaps.some((s) => s.exists()) && !pkgSnap.exists()) { window.location.replace('dashboard.html'); return; }
        FIELDS.forEach((f, i) => { state.user[f] = snaps[i].val(); });
        if (!state.user.email) state.user.email = user.email || '';
        if (state.user.banned === true || state.user.banned === 'true') {
            showToast('Your account is blocked. Please contact support.', 'error');
            try { await signOut(auth); } catch (_) {}
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }
        fillSidebar();

        const pkgs = pkgSnap.val() || {};
        const keys = Object.keys(pkgs);           // same order as old page → same invoice numbers
        state.list = keys
            .map((k, i) => (pkgs[k] && typeof pkgs[k] === 'object') ? normalise(k, pkgs[k], i, user.uid) : null)
            .filter(Boolean)
            .sort((a, b) => b.start - a.start);   // newest first on screen

        if (!state.list.length) { renderEmpty(); return; }
        render();
    } catch (error) {
        console.error('Error loading invoice:', error);
        $('invoiceContent').innerHTML = `
        <div class="card-glass state-box">
            <i class="bi bi-wifi-off"></i>
            <h4>Could not load your statement</h4>
            <p class="text-muted">Please check your internet connection.</p>
            <button type="button" class="btn-primary-custom" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i> Retry</button>
        </div>`;
    }
});

// ============================================================
// App shell
// ============================================================
(function setupShell() {
    const panel = $('sidebarPanel'), overlay = $('sidebarOverlay'), toggle = $('sidebarToggle');
    const open = () => { panel?.classList.add('open'); overlay?.classList.add('active'); toggle?.setAttribute('aria-expanded', 'true'); document.body.style.overflow = 'hidden'; };
    const close = () => { panel?.classList.remove('open'); overlay?.classList.remove('active'); toggle?.setAttribute('aria-expanded', 'false'); document.body.style.overflow = ''; };
    toggle?.addEventListener('click', open);
    $('bottomMenuBtn')?.addEventListener('click', open);
    $('sidebarClose')?.addEventListener('click', close);
    overlay?.addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    window.addEventListener('resize', () => { if (window.innerWidth > 991) close(); });
    $('logoutBtnSidebar')?.addEventListener('click', async (e) => {
        e.preventDefault();
        try { await signOut(auth); } catch (err) { console.error('Logout error:', err); }
        window.location.replace('login.html');
    });
})();

const offConn = onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});
window.addEventListener('pagehide', () => { try { offConn(); } catch (_) {} });

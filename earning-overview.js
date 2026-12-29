// ============================================================
// EARNING-OVERVIEW.JS — v3 (29 Dec 2026)
// v3: new card "Direct Offer Income (Lifetime)". READ ONLY — it adds up what
//     is already saved in Firebase for this user (no new data, no rule change):
//       direct_offer/list                      → all offers
//       direct_offer/{id}/config               → offer name + dates
//       direct_offer/{id}/user_claims/{uid}    → reward earned in that offer
//       direct_offer/{id}/user_withdrawals/{uid} → withdrawals + status
//       users/{uid}/offer_transactions         → extra history (offers whose
//                                                 data is no longer in the list)
//     Offer income is EXTRA: it is not part of the earning limit (3X).
//     Deleted old data simply is not counted.
// ------------------------------------------------------------
// v2 (11 Dec 2026)
// v2: the multiplier always comes from the admin panel (1X–6X, e.g. 2X,
//     3X, 4.5X, 6X) — every label, the hold reason and the upgrade note use
//     it. Own-package rank condition removed (rank needs Team Business
//     only). Hold wording = "On Hold". Old "2X" texts saved by the server
//     are shown with the current multiplier.
// ------------------------------------------------------------
// v1 (11 Dec 2026)
// ------------------------------------------------------------
// DISPLAY ONLY. Every number comes from the Cloud Function
// earningOverview (server ledger). This page never credits, buys,
// releases or calculates eligibility — it only shows what the server
// says. "Upgrade" just opens the normal Buy Package page.
// While the admin has the 2X limit OFF, members see a short "coming
// soon" note (admins can preview with ?preview=1).
// ============================================================
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { getDatabase, ref, get, onValue } from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";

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

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const usd = (v) => '$' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = (ts) => ts ? new Date(ts).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const PREVIEW = new URLSearchParams(location.search).get('preview') === '1';

const STATUS = {
    active: { label: 'Active', cls: 'ok', icon: 'bi-check-circle-fill', text: 'You are earning normally.' },
    near_limit: { label: 'Near limit', cls: 'warn', icon: 'bi-exclamation-circle-fill', text: 'You have used 80% or more of your earning limit.' },
    limit_reached: { label: 'Limit reached', cls: 'bad', icon: 'bi-x-octagon-fill', text: 'Referral income is paused and rank rewards are on hold until you buy a new package.' },
    no_package: { label: 'No package', cls: 'bad', icon: 'bi-box-seam', text: 'Buy a package to start earning referral income and rank rewards.' }
};

function stat(label, value, sub, cls = '', icon = 'bi-circle', color = 'var(--rnd-green)') {
    return `<div class="eo-stat ${cls}" style="--c:${color}"><div class="eo-stat-ico"><i class="bi ${icon}"></i></div><div class="eo-stat-body"><span>${label}</span><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ''}</div></div>`;
}

function render(o) {
    const st = STATUS[o.earning.status] || STATUS.active;
    const p = Math.max(0, Math.min(100, num(o.earning.progress)));
    const held = (o.rank.held || []).filter((h) => h.status === 'held');
    const nr = o.business.nextRank;
    const lapses = o.lapse.history || [];
    const m0 = num(o.multiplier);
    const mult = m0 >= 1 && m0 <= 6 ? +m0.toFixed(2) : 2;
    const limitText = `${mult}X earning limit reached`;
    LIMIT_X = mult;

    $('eoContent').innerHTML = `
    <section class="card-glass eo-hero ${st.cls}">
      <div class="eo-ring ${st.cls}" style="--p:${p.toFixed(2)}" role="img" aria-label="${p.toFixed(1)}% of earning limit used">
        <div class="eo-ring-in"><b>${p.toFixed(0)}%</b><small>used</small></div>
      </div>
      <div class="eo-hero-main">
        <div class="eo-hero-top">
          <div style="min-width:0">
            <div class="eo-k"><span class="eo-x">${mult}X</span> Your earning limit</div>
            <div class="eo-big">${usd(o.earning.earned)} <span>of ${usd(o.package.limit)}</span></div>
          </div>
          <span class="eo-badge ${st.cls}"><i class="bi ${st.icon}"></i>${st.label}</span>
        </div>
        <div class="eo-bar ${st.cls}" role="progressbar" aria-valuenow="${p}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p}%"></i></div>
        <div class="eo-bar-row"><span>${p.toFixed(1)}% used</span><span><b>${usd(o.earning.remaining)}</b> remaining</span></div>
        <p class="eo-note"><i class="bi bi-info-circle"></i><span>${st.text} Daily Release is not part of this limit and continues as per your packages.</span></p>
      </div>
    </section>

    <section class="eo-grid4">
      ${stat('Total Packages', usd(o.package.invested), 'all packages you bought', '', 'bi-box-seam', 'var(--rnd-violet)')}
      ${stat('Maximum Earning (' + mult + 'X)', usd(o.package.limit), 'packages × ' + mult, '', 'bi-bullseye', 'var(--rnd-blue)')}
      ${stat('Total Eligible Earning', usd(o.earning.earned), 'referral + rank rewards', '', 'bi-graph-up-arrow', 'var(--rnd-gold)')}
      ${stat('Remaining Earning', usd(o.earning.remaining), 'you can still earn', o.earning.remaining > 0 ? 'good' : 'bad', 'bi-hourglass-split', o.earning.remaining > 0 ? 'var(--rnd-green)' : 'var(--rnd-red)')}
    </section>

    <section class="eo-cols">
      <div class="card-glass">
        <div class="section-head"><h2><i class="bi bi-cash-stack"></i>Earning Details</h2></div>
        <div class="eo-row"><span>Referral Income Earned</span><b>${usd(o.earning.referral)}</b></div>
        <div class="eo-row"><span>Rank Rewards Earned</span><b>${usd(o.earning.rank)}</b></div>
        <div class="eo-row"><span>Total Eligible Earning</span><b>${usd(o.earning.earned)}</b></div>
        <div class="eo-row"><span>Remaining Eligible Earning</span><b class="${o.earning.remaining > 0 ? 'g' : 'r'}">${usd(o.earning.remaining)}</b></div>
        <div class="eo-row"><span>Current Status</span><b class="${st.cls === 'ok' ? 'g' : st.cls === 'warn' ? 'y' : 'r'}">${st.label}</b></div>
      </div>

      <div class="card-glass">
        <div class="section-head"><h2><i class="bi bi-diagram-3"></i>Business</h2></div>
        <div class="eo-row"><span>Completed Team Business</span><b>${usd(o.business.teamBusiness)}</b></div>
        ${nr ? `
        <div class="eo-row"><span>Next Rank</span><b>${esc(nr.rank)}</b></div>
        <div class="eo-row"><span>Required Business</span><b>${usd(nr.requiredBusiness)}</b></div>
        <div class="eo-row"><span>Remaining Business</span><b class="y">${usd(nr.remainingBusiness)}</b></div>
` :
        `<div class="eo-row"><span>Rank</span><b class="g">Top rank reached</b></div>`}
        <div class="eo-row"><span>Lapsed Business Volume</span><b class="${o.business.lapsedBV > 0 ? 'r' : ''}">${usd(o.business.lapsedBV)}</b></div>
      </div>
    </section>

    <section class="card-glass eo-offer" id="eoOffer" hidden></section>

    <section class="eo-cols">
      <div class="card-glass">
        <div class="section-head"><h2><i class="bi bi-trophy"></i>Rank Rewards</h2></div>
        <div class="eo-row"><span>Total Rank Rewards Earned</span><b>${usd(num(o.rank.earned) + num(o.rank.heldTotal))}</b></div>
        <div class="eo-row"><span>Released (paid to Deposit Wallet)</span><b class="g">${usd(o.rank.earned)}</b></div>
        <div class="eo-row"><span>On Hold</span><b class="${o.rank.heldTotal > 0 ? 'y' : ''}">${usd(o.rank.heldTotal)}</b></div>
        ${held.length ? `
        <div class="eo-held">
          ${held.map((h) => `
            <div class="eo-held-item">
              <div><b>${esc(h.rank)}</b><small>Qualified ${esc(date(h.qualifiedAt))} • ${esc(limitText)}</small></div>
              <div class="eo-held-amt"><b>${usd(h.remaining)}</b><small>On Hold (of ${usd(h.amount)})</small></div>
            </div>`).join('')}
        </div>` : '<p class="eo-empty">No rank reward On Hold.</p>'}
      </div>

      <div class="card-glass">
        <div class="section-head"><h2><i class="bi bi-arrow-up-circle"></i>Package Upgrade</h2></div>
        <div class="eo-row"><span>Current Packages</span><b>${usd(o.package.invested)}</b></div>
        <div class="eo-row"><span>Current Limit</span><b>${usd(o.package.limit)}</b></div>
        ${o.upgrade.packageNeededForHeld > 0 ? `
        <div class="eo-row"><span>Package needed to release all held rewards</span><b class="y">${usd(o.upgrade.packageNeededForHeld)}</b></div>` : ''}
        <div class="eo-row"><span>After a $100 package — new limit</span><b>${usd(o.upgrade.example100.newLimit)}</b></div>
        <div class="eo-row"><span>After a $100 package — remaining earning</span><b class="g">${usd(o.upgrade.example100.newRemaining)}</b></div>
        <p class="eo-note"><i class="bi bi-lightbulb"></i>Every $1 of new package adds $${mult} to your earning limit. Held rank rewards are paid automatically after the purchase.</p>
        <a href="buy-package.html" class="btn-primary-custom eo-btn"><i class="bi bi-box-seam"></i> Upgrade / Buy Package</a>
      </div>
    </section>

    <section class="card-glass">
      <div class="section-head"><h2><i class="bi bi-slash-circle"></i>Lapse Information</h2></div>
      <div class="eo-grid2">
        ${stat('Total Lapsed Referral Income', usd(o.lapse.income), 'not paid — never comes back', o.lapse.income > 0 ? 'bad' : '', 'bi-slash-circle', 'var(--rnd-red)')}
        ${stat('Total Lapsed Business Volume', usd(o.lapse.bv), 'not added to your team business', o.lapse.bv > 0 ? 'bad' : '', 'bi-diagram-3', 'var(--rnd-red)')}
      </div>
      ${lapses.length ? `
      <div class="eo-lapse-list">
        ${lapses.map((l) => `
          <div class="eo-lapse">
            <span class="eo-lvl">L${esc(l.level)}</span>
            <div class="eo-lapse-main"><b>${esc(l.fromName || 'Team member')}</b><small>${esc(date(l.at))} • package ${usd(l.packageAmount)}${num(l.paid) > 0 ? ` • paid ${usd(l.paid)}` : ''}</small></div>
            <div class="eo-lapse-amt">${num(l.lapsedIncome) > 0 ? `<b>−${usd(l.lapsedIncome)}</b>` : ''}${num(l.lapsedBV) > 0 ? `<small>BV ${usd(l.lapsedBV)}</small>` : ''}</div>
          </div>`).join('')}
      </div>` : '<p class="eo-empty">No lapse so far.</p>'}
    </section>`;
}

// ============================================================
// Direct Offer Income (Lifetime) — read only
// ============================================================
let LIMIT_X = 0;
const OFFER_ROOT = 'direct_offer';
const OK_ID = /^[a-z0-9_]{3,40}$/;
const soft = (p) => p.then((s) => (s && s.val()) || null, () => null);

function ensureOfferBox() {
    if (!$('eoOffer')) $('eoContent').insertAdjacentHTML('beforeend', '<section class="card-glass eo-offer" id="eoOffer" hidden></section>');
}

async function loadOfferIncome(uid) {
    try {
        const [list, txs] = await Promise.all([soft(get(ref(db, `${OFFER_ROOT}/list`))), soft(get(ref(db, `users/${uid}/offer_transactions`)))]);
        const ids = Object.keys(list || {}).filter((id) => OK_ID.test(id));
        const offers = await Promise.all(ids.map(async (id) => {
            const [cfg, claims, wds] = await Promise.all([
                soft(get(ref(db, `${OFFER_ROOT}/${id}/config`))),
                soft(get(ref(db, `${OFFER_ROOT}/${id}/user_claims/${uid}`))),
                soft(get(ref(db, `${OFFER_ROOT}/${id}/user_withdrawals/${uid}`)))
            ]);
            const o = { id, name: String((cfg && cfg.name) || list[id] || id), start: num(cfg && cfg.start), end: num(cfg && cfg.end), claimed: 0, paid: 0, pending: 0, wids: new Set() };
            Object.values(claims || {}).forEach((c) => { o.claimed += num(c && c.reward); });
            Object.entries(wds || {}).forEach(([wid, w]) => addWithdrawal(o, wid, w));
            return o;
        }));

        // History saved on the user (catches offers whose own data is gone)
        const byName = {};
        offers.forEach((o) => { byName[o.name.toLowerCase()] = o; });
        const known = new Set(); offers.forEach((o) => o.wids.forEach((w) => known.add(w)));
        Object.entries(txs || {}).forEach(([txId, t]) => {
            if (!t || t.type !== 'direct_offer_withdrawal') return;
            const wid = String(t.withdrawalId || txId);
            if (known.has(wid)) return;
            const name = String(t.subtype || 'Direct Offer').replace(/\s*Withdrawal$/i, '').trim() || 'Direct Offer';
            let o = byName[name.toLowerCase()];
            if (!o) { o = { id: name, name, start: 0, end: num(t.timestamp), claimed: 0, paid: 0, pending: 0, wids: new Set() }; byName[name.toLowerCase()] = o; offers.push(o); }
            addWithdrawal(o, wid, t);
            known.add(wid);
        });

        const rows = offers.map((o) => {
            const earned = Math.max(o.claimed, o.paid + o.pending);
            return { ...o, earned, left: Math.max(0, earned - o.paid - o.pending) };
        }).filter((o) => o.earned > 0.004).sort((a, b) => (b.end || 0) - (a.end || 0));
        renderOfferIncome(rows);
    } catch (e) {
        console.warn('Offer income skipped:', e);
    }
}

function addWithdrawal(o, wid, w) {
    if (!w) return;
    const st = String(w.status || 'pending').toLowerCase();
    const a = num(w.amount);
    if (st === 'paid') o.paid += a;
    else if (st === 'pending' || st === 'approved') o.pending += a;
    o.wids.add(String(wid));
}

function renderOfferIncome(rows) {
    ensureOfferBox();
    const box = $('eoOffer');
    const t = rows.reduce((a, o) => ({ earned: a.earned + o.earned, paid: a.paid + o.paid, pending: a.pending + o.pending, left: a.left + o.left }), { earned: 0, paid: 0, pending: 0, left: 0 });
    const range = (o) => o.start && o.end ? `${date(o.start)} – ${date(o.end)}` : (o.end ? date(o.end) : '');
    box.innerHTML = `
      <div class="section-head eo-offer-head">
        <h2><i class="bi bi-gift"></i>Direct Offer Income (Lifetime)</h2>
        <span class="eo-offer-tag"><i class="bi bi-plus-circle"></i>Extra income · not counted in your ${LIMIT_X ? LIMIT_X + 'X ' : ''}earning limit</span>
      </div>
      <div class="eo-grid4">
        ${stat('Total Offer Income', usd(t.earned), 'from all Direct Offers', '', 'bi-gift', 'var(--rnd-gold)')}
        ${stat('Received', usd(t.paid), 'paid to your wallet', t.paid > 0 ? 'good' : '', 'bi-check-circle', 'var(--rnd-green)')}
        ${stat('In Process', usd(t.pending), 'waiting for admin', '', 'bi-hourglass-split', 'var(--rnd-blue)')}
        ${stat('Not Withdrawn', usd(t.left), 'earned, not requested', '', 'bi-wallet2', 'var(--rnd-violet)')}
      </div>
      ${rows.length ? `
      <div class="eo-offer-list">
        ${rows.map((o) => `
          <div class="eo-offer-item">
            <div class="eo-offer-main"><b>${esc(o.name)}</b><small>${esc(range(o))}</small></div>
            <div class="eo-offer-amt">
              <b>${usd(o.earned)}</b>
              <small>${o.paid > 0 ? `<span class="g">Received ${usd(o.paid)}</span>` : ''}${o.pending > 0 ? `<span class="y">In process ${usd(o.pending)}</span>` : ''}${o.left > 0.004 ? `<span>Not withdrawn ${usd(o.left)}</span>` : ''}</small>
            </div>
          </div>`).join('')}
      </div>` : '<p class="eo-empty">No Direct Offer income yet. Invite direct referrals during an offer to earn extra.</p>'}
      <p class="eo-note"><i class="bi bi-info-circle"></i><span>Direct Offer rewards are paid separately in USDT. They are extra income and do not use your earning limit. "Received" counts only payments the admin has completed.</span></p>`;
    box.hidden = false;
}

function renderComingSoon() {
    $('eoContent').innerHTML = `
      <div class="card-glass state-box">
        <i class="bi bi-speedometer2" style="color:var(--rnd-mint)"></i>
        <h4>Earning Overview</h4>
        <p class="text-muted">This page will be available soon.</p>
        <a href="dashboard.html" class="btn-primary-custom">Go to Dashboard</a>
      </div>`;
}

function renderError() {
    $('eoContent').innerHTML = `
      <div class="card-glass state-box">
        <i class="bi bi-wifi-off"></i>
        <h4>Could not load your earning overview</h4>
        <p class="text-muted">Please check your internet connection.</p>
        <button type="button" class="btn-primary-custom" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i> Retry</button>
      </div>`;
}

async function fillSidebar(uid) {
    try {
        const [n, l1] = await Promise.all([get(ref(db, `users/${uid}/name`)), get(ref(db, `users/${uid}/teamStructure/level1`))]);
        const name = String(n.val() || 'User');
        if ($('sidebarName')) $('sidebarName').textContent = name;
        if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + uid;
        if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (name.trim().charAt(0) || 'U').toUpperCase();
        if ($('referralBadge')) $('referralBadge').textContent = num(l1.val());
    } catch (_) { /* not important */ }
}

let started = false;
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.replace('login.html'); return; }
    if (started) return;
    started = true;
    fillSidebar(user.uid);
    try {
        const res = await httpsCallable(fns, 'earningOverview', { timeout: 60000 })({});
        const o = res.data || {};
        if (!o.ok) { renderError(); loadOfferIncome(user.uid); return; }
        if (!o.enabled && !PREVIEW) { renderComingSoon(); loadOfferIncome(user.uid); return; }
        render(o);
        loadOfferIncome(user.uid);
    } catch (err) {
        console.error('earningOverview error:', err);
        if (String(err && err.code || '').includes('permission-denied')) {
            try { await signOut(auth); } catch (_) {}
            window.location.replace('login.html');
            return;
        }
        renderError();
        loadOfferIncome(user.uid);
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

// ============================================================
// RND STAKING - REFERRALS.JS (v10)
// ============================================================
// v10 (31 Dec 2026): PRIVACY (Firebase Rules v41)
//   - Members can no longer read other members' full records.
//     The list of direct members of you / your team now comes from the
//     server function teamDirects (it checks that the member really is
//     in YOUR team). Business numbers are read from the few public
//     fields (packages, teamBusiness, teamStructure, referralCode).
//   - Same page, same numbers, same design.
// ============================================================
// v9 (11 Dec 2026): LEVELS FROM THE ADMIN PANEL
//   - Level tabs, level cards and the % per level follow
//     settings/commission/levels (Business Settings in the admin panel,
//     1–10 levels). Live: when the admin changes it, the page updates.
//   - A level that already has members or earnings is always shown
//     (old 5-level data never disappears).
//   - Reads level6–10Earnings too (tiny fields). Same lazy loading:
//     a deeper level is only read when its tab is opened.
//   - Bad or missing setting → 8/4/2/1/1/1/1/1/0.5/0.5 (same as the server v3.9).
//   - Referral link domain → staking.rndrandigital.com.
// ============================================================
// v8 (8 Dec 2026):
//   - Every team member now shows his BUSINESS:
//       Own business  = his active + completed packages (refunded not
//                       counted) — same way as the Dashboard / Invoice
//       Team business = business of his whole team (teamBusiness)
//       Directs       = how many people he joined himself
//   - Each level shows its total business; members can be sorted by
//     business and searched by name / email / ID (big teams).
//   - Top card: Total Team Business (business of the whole team below you;
//     your own packages are NOT included).
//   - Commission History shows the member's NAME (no user ID).
//   - Still READ ONLY — nothing is written to the database.
// ============================================================
// v7 (vs v6.1):
//   - New design (same app shell as the dashboard).
//   - Firebase cost: team members are read from the small
//     users/{uid}/directReferrals list (+ 2 tiny fields per member)
//     instead of downloading every member's WHOLE user record.
//     If that list is missing/incomplete (old accounts), it falls back
//     to the old indexed referredBy search, so nobody is missed.
//   - Members also matched by uid (not only referral code).
//   - Commission column clearly marked as an estimate.
// ============================================================
// 📌 RULES:
// 1. Clean UI - koi warning message user ko nahi
// 2. Name, Email, User ID, Commission sab dikhta hai
// 3. READ ONLY - database me koi write nahi
// 4. Styles referrals.css me hain (JS me inline CSS nahi)
// 5. Sirf zaroorat ka data download hota hai:
//    - Summary: sirf chhote child nodes (teamStructure, wallet, earnings)
//    - Members: indexed query (referredBy) - poora /users kabhi nahi
//    - Level 2-5: sirf tab load hote hain jab user tab kholta hai
//    - Commission history: sirf last 20, "Load More" par agle 20
//    - Cache: sessionStorage me 5 minute (page switch par dubara download nahi)
// ============================================================
//
// ⚠️ Firebase Rules me ye zaroor ho (users ke andar):
//    ".indexOn": ["referredBy"]
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import {
    getDatabase, ref, get, onValue, query,
    orderByChild, orderByKey, equalTo, limitToLast, endBefore
} from "firebase/database";
import { getFunctions, httpsCallable } from "firebase/functions";

// ============================================================
// CONFIG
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

const DOMAIN = "https://staking.rndrandigital.com";
let teamDirectsFn = null;   // set after initializeApp (v10)
const directsCache = new Map();   // uid → [{ uid, name, email, joinedAt }]
const REGISTER_URL = `${DOMAIN}/register.html`;

const PAGE_SIZE = 20;            // commission history per page
const MEMBERS_PAGE = 25;         // members rows per "Load More"
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const FETCH_CONCURRENCY = 8;     // parallel queries for deeper levels
const MASK_DOWNLINE_EMAIL = true; // Level 2-5 ki email partially hidden (privacy)
const ALL_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];   // most the admin panel allows
const DEFAULT_PCT = [8, 4, 2, 1, 1, 1, 1, 1, 0.5, 0.5];   // v9.1 (22 Dec 2026): 10 levels, same as server v3.9
let commissionPct = DEFAULT_PCT.slice();               // % per level (admin panel)
let commissionLoaded = false;
let RATES = {};                                        // level → fraction (for the estimate)
const COLORS = { 1: '#22c55e', 2: '#34d399', 3: '#60a5fa', 4: '#a78bfa', 5: '#f472b6', 6: '#fbbf24', 7: '#22d3ee', 8: '#fb923c', 9: '#c084fc', 10: '#94a3b8' };
function setCommission(raw) {
    let arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object') ? Object.keys(raw).sort((a, b) => a - b).map((k) => raw[k]) : null;
    let ok = !!(arr && arr.length && arr.length <= 10);
    if (ok) {
        arr = arr.map(Number);
        const t = arr.reduce((a, v) => a + v, 0);
        ok = arr.every((v) => Number.isFinite(v) && v >= 0 && v <= 50) && t > 0 && t <= 60;
    }
    commissionPct = ok ? arr : DEFAULT_PCT.slice();
    RATES = {};
    commissionPct.forEach((v, i) => { RATES[i + 1] = v / 100; });
}
setCommission(null);
// Levels shown: the admin's levels + any level that already has members/earnings
function shownLevels() {
    const ts = (summary && summary.teamStructure) || {};
    let n = commissionPct.length;
    for (const l of ALL_LEVELS) if (num(ts[`level${l}`]) > 0 || num(summary && summary[`level${l}Earnings`]) > 0) n = Math.max(n, l);
    return ALL_LEVELS.slice(0, Math.max(1, Math.min(10, n)));
}
const pctLabel = (l) => (commissionPct[l - 1] !== undefined ? `${commissionPct[l - 1]}%` : '—');

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
teamDirectsFn = httpsCallable(getFunctions(app, 'asia-southeast1'), 'teamDirects', { timeout: 60000 });

// Sirf ye chhote fields real-time sune jaate hain (poora user doc nahi)
const SUMMARY_FIELDS = [
    'referralCode', 'name', 'username', 'teamStructure', 'referralWallet', 'teamBusiness',
    'level1Earnings', 'level2Earnings', 'level3Earnings', 'level4Earnings', 'level5Earnings',
    'level6Earnings', 'level7Earnings', 'level8Earnings', 'level9Earnings', 'level10Earnings'
];

// ============================================================
// STATE
// ============================================================
let currentUserId = null;
let unsubscribers = [];
let summary = {};
let received = new Set();
let shellBuilt = false;
let renderTimer = null;
let lastEarningsSig = null;
let activeLevel = 1;
let sortMode = 'newest';   // 'newest' | 'business'
let searchText = '';
const nameCache = new Map(); // uid / username → name (commission history)
let gen = 0; // refresh hone par purane async results ignore karne ke liye

const levels = {};
ALL_LEVELS.forEach(l => { levels[l] = { status: 'idle', data: [], visible: MEMBERS_PAGE, promise: null }; });
const history = { items: [], oldestKey: null, hasMore: false, loading: false, loaded: false };

// ============================================================
// UTILITIES
// ============================================================
const $ = (id) => document.getElementById(id);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const money = (v) => num(v).toFixed(2);
const money0 = (v) => num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Own business = active + completed packages, refunded / cancelled not counted (same as Dashboard)
function ownBusinessOf(packages) {
    let total = 0;
    if (packages && typeof packages === 'object') {
        for (const p of Object.values(packages)) {
            if (!p || typeof p !== 'object') continue;
            const st = String(p.status || '').toLowerCase();
            if ((st === 'active' || st === 'completed') && p.refunded !== true) total += num(p.totalAmount ?? p.usdtAmount);
        }
    }
    return Math.round(total * 100) / 100;
}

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
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

function formatDate(ts) {
    if (!ts) return 'N/A';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return 'N/A';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function maskEmail(email) {
    if (!email || !email.includes('@')) return 'N/A';
    const [user, domain] = email.split('@');
    return `${user.slice(0, 2)}***@${domain}`;
}

function getLevelCommission(stake, level) {
    return num(stake) * (RATES[level] || 0);
}

// ---------- sessionStorage cache ----------
const cacheKey = (level) => `rnd_ref8_${currentUserId}_L${level}`;

function readCache(level) {
    try {
        const raw = sessionStorage.getItem(cacheKey(level));
        if (!raw) return null;
        const { t, data } = JSON.parse(raw);
        if (Date.now() - t > CACHE_TTL || !Array.isArray(data)) return null;
        return data;
    } catch { return null; }
}

function writeCache(level, data) {
    try { sessionStorage.setItem(cacheKey(level), JSON.stringify({ t: Date.now(), data })); } catch { /* storage full - ignore */ }
}

function clearCache() {
    try { ALL_LEVELS.forEach(l => sessionStorage.removeItem(cacheKey(l))); } catch { /* ignore */ }
}

// ---------- limited-concurrency runner ----------
async function runPool(items, limit, worker) {
    const out = new Array(items.length);
    let i = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) {
            const idx = i++;
            out[idx] = await worker(items[idx]);
        }
    });
    await Promise.all(runners);
    return out;
}

// ============================================================
// SIDEBAR
// ============================================================
function setupSidebar() {
    const panel = $('sidebarPanel');
    const overlay = $('sidebarOverlay');
    const toggleBtn = $('sidebarToggle');
    const open = () => {
        panel?.classList.add('open');
        overlay?.classList.add('active');
        panel?.setAttribute('aria-hidden', 'false');
        toggleBtn?.setAttribute('aria-expanded', 'true');
        document.body.style.overflow = 'hidden';
        $('sidebarClose')?.focus();
    };
    const close = () => {
        panel?.classList.remove('open');
        overlay?.classList.remove('active');
        panel?.setAttribute('aria-hidden', 'true');
        toggleBtn?.setAttribute('aria-expanded', 'false');
        document.body.style.overflow = '';
    };
    $('sidebarToggle')?.addEventListener('click', open);
    $('bottomMenuBtn')?.addEventListener('click', open);
    window.addEventListener('resize', () => { if (window.innerWidth > 991) close(); });
    $('sidebarClose')?.addEventListener('click', close);
    overlay?.addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

    $('logoutBtnSidebar')?.addEventListener('click', async (e) => {
        e.preventDefault();
        try {
            cleanup();
            clearCache();
            await signOut(auth);
            window.location.href = 'login.html';
        } catch {
            showToast('Error logging out', 'error');
        }
    });
}

// ============================================================
// MEMBERS - indexed queries (poora /users kabhi download nahi)
// ============================================================
async function readSmall(path) {
    const snap = await get(ref(db, path));
    return snap.exists() ? snap.val() : null;
}

// v10: direct members come from the server (teamDirects), 50 parents per call
async function prefetchDirects(uids) {
    const need = [...new Set(uids)].filter((u) => u && !directsCache.has(u));
    for (let i = 0; i < need.length; i += 50) {
        const part = need.slice(i, i + 50);
        const res = await teamDirectsFn({ uids: part });
        const d = (res && res.data && res.data.directs) || {};
        part.forEach((u) => directsCache.set(u, Array.isArray(d[u]) ? d[u] : []));
    }
}

// Direct members of `parent` + 4 tiny public reads per member
async function fetchDirectReferrals(parent) {
    const uid = parent.uid;
    if (!directsCache.has(uid)) await prefetchDirects([uid]);
    const entries = directsCache.get(uid) || [];
    return runPool(entries, FETCH_CONCURRENCY, async (v) => {
        const id = v.uid;
        const [pkgs, team, l1m, rc] = await Promise.all([
            readSmall(`users/${id}/packages`).catch(() => null),
            readSmall(`users/${id}/teamBusiness`).catch(() => 0),
            readSmall(`users/${id}/teamStructure/level1`).catch(() => 0),
            readSmall(`users/${id}/referralCode`).catch(() => null)
        ]);
        return {
            uid: id,
            name: v.name || '',
            email: v.email || '',
            createdAt: v.joinedAt || null,
            referralCode: rc || id,
            ownBusiness: ownBusinessOf(pkgs),
            teamBusiness: num(team),
            directs: num(l1m)
        };
    });
}

function loadLevelData(level) {
    const st = levels[level];
    if (st.status === 'ready') return Promise.resolve(st.data);
    if (st.promise) return st.promise;

    const myGen = gen;
    st.status = 'loading';

    st.promise = (async () => {
        try {
            const cached = readCache(level);
            if (cached) {
                if (myGen === gen) { st.data = cached; st.status = 'ready'; }
                return cached;
            }

            let parents;
            if (level === 1) {
                parents = [{ uid: currentUserId, referralCode: summary.referralCode || currentUserId }];
            } else {
                const prev = await loadLevelData(level - 1);
                const seenP = new Set();
                parents = prev.filter(m => m.uid && !seenP.has(m.uid) && seenP.add(m.uid));
            }

            // Loop / duplicate se bachne ke liye: upar ke levels + khud ko skip
            const seen = new Set([currentUserId]);
            for (let l = 1; l < level; l++) levels[l].data.forEach(m => seen.add(m.uid));

            await prefetchDirects(parents.map((p) => p.uid));
            const results = await runPool(parents, 4, fetchDirectReferrals);
            const list = [];
            results.forEach(arr => arr.forEach(m => {
                if (!seen.has(m.uid)) { seen.add(m.uid); list.push(m); }
            }));
            list.sort((a, b) => (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0));

            if (myGen === gen) {
                st.data = list;
                st.status = 'ready';
                writeCache(level, list);
            }
            return list;
        } catch (err) {
            console.error(`Level ${level} load error:`, err);
            if (myGen === gen) st.status = 'error';
            throw err;
        } finally {
            if (myGen === gen) st.promise = null;
        }
    })();

    return st.promise;
}

async function showLevel(level) {
    activeLevel = level;
    renderMembers();
    try {
        await loadLevelData(level);
    } catch { /* error state render me dikhega */ }
    renderMembers();
}

function refreshMembers() {
    gen++;
    clearCache();
    directsCache.clear();
    ALL_LEVELS.forEach(l => { levels[l] = { status: 'idle', data: [], visible: MEMBERS_PAGE, promise: null }; });
    showLevel(activeLevel);
}

// ============================================================
// COMMISSION HISTORY - sirf last N, "Load More" par agle N
// ============================================================
async function loadHistory(reset = false) {
    if (history.loading) return;
    history.loading = true;
    if (reset) {
        history.items = [];
        history.oldestKey = null;
        history.hasMore = false;
        history.loaded = false;
    }
    renderHistory();

    try {
        const base = ref(db, `users/${currentUserId}/commissionHistory`);
        const q = history.oldestKey !== null
            ? query(base, orderByKey(), endBefore(history.oldestKey), limitToLast(PAGE_SIZE))
            : query(base, orderByKey(), limitToLast(PAGE_SIZE));
        const snap = await get(q);

        const batch = [];
        snap.forEach(c => {
            const v = c.val();
            batch.push({ key: c.key, ...(v && typeof v === 'object' ? v : {}) });
        });

        if (batch.length) {
            history.oldestKey = batch[0].key;
            await resolveNames(batch);
            history.items.push(...batch.reverse()); // newest first
        }
        history.hasMore = batch.length === PAGE_SIZE;
        history.loaded = true;
    } catch (err) {
        console.error('History load error:', err);
        history.loaded = true;
    } finally {
        history.loading = false;
        renderHistory();
    }
}

// ---------- names for the commission history (no user IDs shown) ----------
async function nameFor(item) {
    const keys = [item.fromUid, item.fromUser].filter((k) => typeof k === 'string' && k && !/[.#$\[\]\/]/.test(k));
    for (const k of keys) {
        if (nameCache.has(k)) return nameCache.get(k);
    }
    // 1) the member list we already loaded
    for (const l of ALL_LEVELS) {
        const m = levels[l].data.find((x) => keys.includes(x.uid) || keys.includes(x.referralCode));
        if (m && m.name) { keys.forEach((k) => nameCache.set(k, m.name)); return m.name; }
    }
    // 2) users/{uid}/name  3) username → uid → name
    let name = '';
    for (const k of keys) {
        try { name = await readSmall(`users/${k}/name`); } catch { name = ''; }
        if (name) break;
    }
    if (!name && item.fromUser) {
        try {
            const uid = await readSmall(`usernames/${item.fromUser}`);
            if (typeof uid === 'string' && uid) name = await readSmall(`users/${uid}/name`);
        } catch { /* not found */ }
    }
    name = typeof name === 'string' && name.trim() ? name.trim() : '';
    keys.forEach((k) => nameCache.set(k, name));
    return name;
}

function pkgOf(item) {
    if (num(item.packageAmount) > 0) return num(item.packageAmount);
    const pct = num(item.percent);
    return pct > 0 ? Math.round(num(item.amount) / (pct / 100) * 100) / 100 : 0;
}

async function resolveNames(batch) {
    await runPool(batch, FETCH_CONCURRENCY, async (item) => {
        try { item._name = await nameFor(item); } catch { item._name = ''; }
    });
}

// ============================================================
// RENDER - SHELL (ek baar) + SECTIONS (alag alag update)
// ============================================================
function buildShell() {
    $('referralContent').innerHTML = `
        <div id="refSummary"></div>
        <section class="section" id="refMembers"></section>
        <section class="section" id="refHistory"></section>`;
    shellBuilt = true;
}

function getDerived() {
    const ts = summary.teamStructure || {};
    const counts = {}, earns = {};
    const LEVELS = shownLevels();
    ALL_LEVELS.forEach(l => {
        counts[l] = num(ts[`level${l}`]);
        earns[l] = num(summary[`level${l}Earnings`]);
    });
    const totalReferrals = ALL_LEVELS.reduce((s, l) => s + counts[l], 0);
    const totalEarn = ALL_LEVELS.reduce((s, l) => s + earns[l], 0);
    const downline = totalReferrals - counts[1];
    const downlineEarn = totalEarn - earns[1];
    return { counts, earns, totalReferrals, totalEarn, downline, downlineEarn, LEVELS };
}

function renderSummary() {
    const d = getDerived();
    const code = summary.referralCode || currentUserId || '';
    const link = `${REGISTER_URL}?ref=${encodeURIComponent(code)}`;
    const shareText = encodeURIComponent('Join me on RND Staking: ' + link);

    const name = summary.name || 'User';
    if ($('sidebarName')) $('sidebarName').textContent = name;
    if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + currentUserId;
    if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(name).trim().charAt(0) || 'U').toUpperCase();
    if ($('referralBadge')) $('referralBadge').textContent = d.counts[1];

    $('refSummary').innerHTML = `
      <section class="ref-hero">
        <div class="ref-hero-main">
          <div class="ref-hero-label">Your referral link</div>
          <div class="ref-link-box">
            <code title="${esc(link)}">${esc(link)}</code>
            <button class="copy-btn" data-copy="${esc(link)}"><i class="bi bi-clipboard"></i> Copy</button>
          </div>
          <div class="ref-hero-row">
            <span class="ref-code">Code: <b>${esc(code)}</b> <button class="mini-btn" data-copy="${esc(code)}">Copy</button></span>
          </div>
          <div class="share-row">
            <a href="https://wa.me/?text=${shareText}" target="_blank" rel="noopener"><i class="bi bi-whatsapp"></i>WhatsApp</a>
            <a href="https://t.me/share/url?url=${encodeURIComponent(link)}" target="_blank" rel="noopener"><i class="bi bi-telegram"></i>Telegram</a>
            <button type="button" data-action="share" data-link="${esc(link)}"><i class="bi bi-share"></i>Share</button>
          </div>
        </div>
        <div class="ref-hero-stats">
          <div class="rs"><div class="n">${d.totalReferrals}</div><div class="l">Total team</div></div>
          <div class="rs"><div class="n">${d.counts[1]}</div><div class="l">Direct (L1)</div></div>
          <div class="rs gold"><div class="n">$${money(d.totalEarn)}</div><div class="l">Total earned</div></div>
          <div class="rs"><div class="n">$${money(summary.referralWallet)}</div><div class="l">Referral Wallet</div></div>
          <div class="rs blue wide"><div class="n">$${money0(summary.teamBusiness)}</div><div class="l">Total Team Business <span class="rs-note">(your own packages not included)</span></div></div>
        </div>
      </section>

      <section class="section">
        <div class="section-head"><h2><i class="bi bi-diagram-3"></i>${d.LEVELS.length}-Level Earnings</h2><span class="text-muted" style="font-size:.82rem">${commissionPct.map((v) => v + '%').join(' + ')} = ${+commissionPct.reduce((a, v) => a + v, 0).toFixed(4)}%</span></div>
        <div class="lvl-grid${d.LEVELS.length > 5 ? ' many' : ''}">
          ${d.LEVELS.map(l => `
            <div class="lvl-card" style="--c:${COLORS[l]}">
              <div class="lvl-top"><span class="lvl-name">Level ${l}</span><span class="lvl-rate">${pctLabel(l)}</span></div>
              <div class="lvl-earn">$${money(d.earns[l])}</div>
              <div class="lvl-count"><i class="bi bi-people"></i>${d.counts[l]} member${d.counts[l] === 1 ? '' : 's'}</div>
            </div>`).join('')}
        </div>
      </section>`;
}

function levelBusiness(level) {
    return levels[level].data.reduce((s, m) => s + num(m.ownBusiness), 0);
}

function filteredMembers(list) {
    const q = searchText.trim().toLowerCase();
    let out = q ? list.filter((m) => [m.name, m.email, m.uid, m.referralCode].some((x) => String(x || '').toLowerCase().includes(q))) : list.slice();
    if (sortMode === 'business') out.sort((a, b) => (num(b.ownBusiness) + num(b.teamBusiness)) - (num(a.ownBusiness) + num(a.teamBusiness)));
    return out;
}

function renderMembers() {
    const host = $('refMembers');
    if (!host) return;
    const d = getDerived();
    const st = levels[activeLevel];
    const color = COLORS[activeLevel];

    if (!d.LEVELS.includes(activeLevel)) activeLevel = 1;
    const tabs = d.LEVELS.map(l => `
        <button class="lvl-tab ${l === activeLevel ? 'active' : ''}" data-level="${l}" style="--c:${COLORS[l]}" role="tab" aria-selected="${l === activeLevel}">
            L${l}<span class="cnt">${d.counts[l]}</span>
        </button>`).join('');

    let body;
    if (st.status === 'loading' || st.status === 'idle') {
        body = `<div class="py-2"><div class="skel"></div><div class="skel"></div><div class="skel" style="width:70%"></div></div>`;
    } else if (st.status === 'error') {
        body = `<div class="ref-center"><i class="bi bi-cloud-slash"></i><p>Unable to load members right now.</p>
                <button class="btn-outline-custom" data-action="retry">Try Again</button></div>`;
    } else if (st.data.length === 0) {
        body = `<div class="ref-center"><i class="bi bi-people"></i>
                <p>${activeLevel === 1 ? 'No referrals yet. Share your referral link to start earning!' : `No Level ${activeLevel} members yet.`}</p></div>`;
    } else {
        const list = filteredMembers(st.data);
        const shown = list.slice(0, st.visible);
        const remaining = list.length - shown.length;
        const maskEmailNow = MASK_DOWNLINE_EMAIL && activeLevel > 1;
        body = `
          <div class="member-tools">
            <div class="m-search"><i class="bi bi-search"></i><input type="search" id="memberSearch" placeholder="Search name, email or ID" value="${esc(searchText)}" autocomplete="off"></div>
            <div class="m-sort" role="group" aria-label="Sort members">
              <button type="button" class="${sortMode === 'newest' ? 'on' : ''}" data-sort="newest">Newest</button>
              <button type="button" class="${sortMode === 'business' ? 'on' : ''}" data-sort="business">Top business</button>
            </div>
          </div>
          ${list.length === 0 ? `<div class="ref-center"><i class="bi bi-search"></i><p>No member matches "${esc(searchText)}".</p></div>` : ''}
          <div class="member-list">
            ${shown.map((r, i) => `
              <div class="member">
                <div class="m-avatar" style="--c:${color}">${esc((r.name || '?').trim().charAt(0).toUpperCase() || '?')}</div>
                <div class="m-main">
                  <div class="m-name">${esc(r.name || 'N/A')}</div>
                  <div class="m-sub">${esc(maskEmailNow ? maskEmail(r.email) : (r.email || 'N/A'))}</div>
                  <div class="m-id" title="${esc(r.uid)}">ID: ${esc(r.uid)} • <i class="bi bi-person-plus"></i> ${num(r.directs)} direct${num(r.directs) === 1 ? '' : 's'}</div>
                </div>
                <div class="m-stats">
                  <div class="m-stake">$${money0(r.ownBusiness)}<small>own business</small></div>
                  <div class="m-team">$${money0(r.teamBusiness)}<small>team business</small></div>
                  <div class="m-comm" style="color:${color}">≈ $${money(getLevelCommission(r.ownBusiness, activeLevel))}<small>your commission</small></div>
                  <div class="m-date">Joined ${formatDate(r.createdAt)}</div>
                </div>
              </div>`).join('')}
          </div>
          ${remaining > 0 ? `<div class="center-row"><button class="btn-outline-custom" data-action="more-members"><i class="bi bi-plus-circle"></i> Load More (${remaining} remaining)</button></div>` : ''}`;
    }

    host.innerHTML = `
      <div class="card-glass">
        <div class="section-head">
          <h2><i class="bi bi-people"></i>Your Team <span class="rate-pill" style="--c:${color}">Level ${activeLevel} • ${RATES[activeLevel] * 100}%</span></h2>
          <button class="btn-outline-custom btn-sm" data-action="refresh" ${st.status === 'loading' ? 'disabled' : ''}><i class="bi bi-arrow-clockwise"></i> Refresh</button>
        </div>
        <div class="lvl-tabs" role="tablist">${tabs}</div>
        ${body}
        <p class="hint"><i class="bi bi-info-circle"></i> Own business = the member's own packages. Team business = business of his whole team. "Your commission" is an estimate (own business × level rate) — your real earnings are in Commission History below.</p>
      </div>`;
}

function renderHistory() {
    const host = $('refHistory');
    if (!host) return;

    let body;
    if (!history.loaded && history.loading) {
        body = `<div class="py-2"><div class="skel"></div><div class="skel"></div><div class="skel" style="width:60%"></div></div>`;
    } else if (history.items.length === 0) {
        body = `<div class="ref-center"><i class="bi bi-inbox"></i><p>No commission history yet.</p></div>`;
    } else {
        body = `
          <div class="hist-list">
            ${history.items.map(item => {
                const lvl = num(item.level) || 1;
                return `
                <div class="hist-item">
                  <span class="hist-lvl" style="--c:${COLORS[lvl] || COLORS[1]}">L${esc(lvl)}</span>
                  <div class="hist-main">
                    <div class="hist-user">${esc(item._name || 'Team member')}</div>
                    <div class="hist-date">Level ${esc(lvl)} • ${formatDate(item.timestamp || item.date)}${pkgOf(item) > 0 ? ` • package $${money0(pkgOf(item))}` : ''}</div>
                  </div>
                  <div class="hist-amt">+$${money(item.amount)}<small>${esc(num(item.percent))}%</small></div>
                </div>`;
            }).join('')}
          </div>
          ${history.hasMore ? `<div class="center-row"><button class="btn-outline-custom" data-action="more-history" ${history.loading ? 'disabled' : ''}><i class="bi bi-plus-circle"></i> ${history.loading ? 'Loading...' : 'Load More'}</button></div>` : ''}`;
    }

    host.innerHTML = `
      <div class="card-glass">
        <div class="section-head"><h2><i class="bi bi-clock-history"></i>Commission History</h2></div>
        ${body}
      </div>`;
}

// ============================================================
// SUMMARY LISTENERS (chhote nodes, real-time)
// ============================================================
function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(onSummaryChanged, 120); // multiple field updates = ek render
}

function onSummaryChanged() {
    if (received.size < SUMMARY_FIELDS.length || !commissionLoaded) return; // pehle sab fields aane do

    if (!summary.referralCode && !summary.name) {
        $('referralContent').innerHTML = `
            <div class="state-box">
                <i class="bi bi-exclamation-triangle" style="color:var(--rnd-gold)"></i>
                <h4>Profile Not Found</h4>
                <p>Please open your dashboard first.</p>
                <a href="dashboard.html" class="btn-primary-custom">Go to Dashboard</a>
            </div>`;
        shellBuilt = false;
        return;
    }

    const firstTime = !shellBuilt;
    if (firstTime) buildShell();
    renderSummary();
    renderMembers();

    if (firstTime) {
        renderHistory();
        loadHistory(true);
        showLevel(1);
    }

    // Nayi commission aayi? to hi history ka pehla page dubara lo
    const sig = ALL_LEVELS.map(l => num(summary[`level${l}Earnings`])).join('|');
    if (lastEarningsSig !== null && sig !== lastEarningsSig) loadHistory(true);
    lastEarningsSig = sig;
}

function startSummaryListeners(uid) {
    // Commission levels from the admin panel (tiny node, live)
    const offC = onValue(ref(db, 'settings/commission/levels'), (snap) => {
        setCommission(snap.val());
        commissionLoaded = true;
        scheduleRender();
    }, () => { setCommission(null); commissionLoaded = true; scheduleRender(); });
    unsubscribers.push(offC);
    SUMMARY_FIELDS.forEach(field => {
        const off = onValue(ref(db, `users/${uid}/${field}`), (snap) => {
            summary[field] = snap.val();
            received.add(field);
            scheduleRender();
        }, (err) => {
            console.error(`Listener error (${field}):`, err);
            showLoadError();
        });
        unsubscribers.push(off);
    });
}

function showLoadError() {
    if (shellBuilt) return;
    $('referralContent').innerHTML = `
        <div class="state-box">
            <i class="bi bi-exclamation-triangle" style="color:var(--rnd-red)"></i>
            <h4>Unable to Load Referrals</h4>
            <p>Please try again later.</p>
            <button class="btn-primary-custom" onclick="location.reload()"><i class="bi bi-arrow-clockwise"></i> Refresh</button>
        </div>`;
}

function showSkeleton() {
    $('referralContent').innerHTML = `
        <div class="card-glass">
            <div class="skel" style="width:40%;height:22px"></div>
            <div class="skel"></div><div class="skel"></div><div class="skel" style="width:75%"></div>
        </div>`;
}

// ============================================================
// EVENTS (delegation - ek hi listener)
// ============================================================
function setupEvents() {
    let searchTimer = null;
    $('referralContent').addEventListener('input', (e) => {
        if (e.target.id !== 'memberSearch') return;
        searchText = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            levels[activeLevel].visible = MEMBERS_PAGE;
            renderMembers();
            const inp = $('memberSearch');
            if (inp) { inp.focus(); const n = inp.value.length; inp.setSelectionRange(n, n); }
        }, 200);
    });
    $('referralContent').addEventListener('click', async (e) => {
        const copyBtn = e.target.closest('[data-copy]');
        if (copyBtn) {
            const text = copyBtn.dataset.copy;
            let ok = false;
            try { await navigator.clipboard.writeText(text); ok = true; } catch {
                try {
                    const ta = document.createElement('textarea');
                    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
                    document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); ta.remove();
                } catch { ok = false; }
            }
            if (ok) {
                const old = copyBtn.innerHTML;
                copyBtn.innerHTML = '<i class="bi bi-check-circle"></i> Copied!';
                setTimeout(() => { copyBtn.innerHTML = old; }, 2000);
            } else {
                showToast('Copy failed. Please copy manually.', 'error');
            }
            return;
        }

        const tab = e.target.closest('[data-level]');
        if (tab) { searchText = ''; showLevel(Number(tab.dataset.level)); return; }

        const sortBtn = e.target.closest('[data-sort]');
        if (sortBtn) { sortMode = sortBtn.dataset.sort; levels[activeLevel].visible = MEMBERS_PAGE; renderMembers(); return; }

        const actionEl = e.target.closest('[data-action]');
        if (!actionEl) return;
        switch (actionEl.dataset.action) {
            case 'share': {
                const link = actionEl.dataset.link;
                if (navigator.share) { try { await navigator.share({ title: 'RND Staking', url: link }); } catch { /* cancelled */ } }
                else { try { await navigator.clipboard.writeText(link); showToast('Referral link copied!'); } catch { showToast('Copy failed.', 'error'); } }
                break;
            }
            case 'more-members':
                levels[activeLevel].visible += MEMBERS_PAGE;
                renderMembers();
                break;
            case 'more-history':
                loadHistory(false);
                break;
            case 'refresh':
                refreshMembers();
                loadHistory(true);
                break;
            case 'retry':
                levels[activeLevel] = { status: 'idle', data: [], visible: MEMBERS_PAGE, promise: null };
                showLevel(activeLevel);
                break;
        }
    });
}

// ============================================================
// LIFECYCLE
// ============================================================
function cleanup() {
    unsubscribers.forEach(off => { try { off(); } catch { /* ignore */ } });
    unsubscribers = [];
    clearTimeout(renderTimer);
}

function start(user) {
    if (currentUserId === user.uid) return; // duplicate auth event par dobara start nahi
    cleanup();
    currentUserId = user.uid;
    summary = {};
    received = new Set();
    shellBuilt = false;
    lastEarningsSig = null;
    showSkeleton();
    startSummaryListeners(user.uid);
}

setupSidebar();
setupEvents();

// Connection indicator in the top bar
onValue(ref(db, '.info/connected'), (snap) => {
    const el = $('liveIndicator');
    if (!el) return;
    const online = snap.val() === true;
    el.classList.toggle('offline', !online);
    const t = el.querySelector('.live-text');
    if (t) t.textContent = online ? 'Live' : 'Offline';
});

onAuthStateChanged(auth, (user) => {
    if (!user) {
        cleanup();
        window.location.href = 'login.html';
        return;
    }
    try {
        start(user);
    } catch (err) {
        console.error('Error in auth handler:', err);
        showLoadError();
    }
});

window.addEventListener('pagehide', cleanup);

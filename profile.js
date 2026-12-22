// ============================================================
// PROFILE.JS — v4
// ------------------------------------------------------------
// v4 (8 Dec 2026):
//   [FIX] Total Stake and Active Packages are now counted from the user's
//         real packages (active + completed, refunded / cancelled not
//         counted) — exactly like Dashboard, Invoice and Referrals. The old
//         stored totalStake / activePackages fields were wrong on some
//         accounts.
//   [FIX] Direct Referrals = the real list of people he joined (same as
//         the Referrals page), not only the stored counter.
//   [EMAIL] After the user clicks the link in the new email, the page
//         refreshes the login and saves the new email in the database by
//         itself. A "waiting for confirmation" note shows until then.
// ============================================================
// PROFILE.JS — v3 (2026 redesign)
// ------------------------------------------------------------
// v3 changes (vs old profile.js):
//   [COST]     Reads only small fields — never the whole users/{uid} node
//              (old code downloaded every package, transaction and history).
//   [SECURITY] Name is shown with textContent / escaping (old code put the
//              name straight into innerHTML = stored XSS, also on admin).
//   [FIX]      Email change uses verifyBeforeUpdateEmail (the old updateEmail
//              fails on current Firebase projects). The new email becomes
//              active only after the user clicks the link; the database
//              email is synced automatically on the next login.
//   [NEW]      Change login password (same strong rules as Register),
//              reset-link option, security status (transfer / withdrawal
//              password, email verified), copy User ID / code / link.
//   [RANK]     Rank title from Team Business (same as dashboard).
// Database writes on this page (own user only — allowed by the rules):
//   users/{uid}/name, nameUpdatedAt
//   users/{uid}/email, emailSyncedAt   (only when Firebase login email changed)
// ============================================================
import { initializeApp } from "firebase/app";
import {
    getAuth, onAuthStateChanged, signOut, updateProfile, verifyBeforeUpdateEmail,
    reauthenticateWithCredential, EmailAuthProvider, updatePassword, sendPasswordResetEmail
} from "firebase/auth";
import { getDatabase, ref, get, update, onValue, query, orderByChild, equalTo } from "firebase/database";
import { rankByBusiness } from "./rank-config.js?v=20261203";
import { getFunctions } from "firebase/functions";
import { createPinKit } from "./security-pin.js?v=20261222";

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
// v-PIN (22 Dec 2026): Security PIN card (Change PIN / Forgot PIN)
const fns = getFunctions(app, 'asia-southeast1');
let pinKit = null;

const DOMAIN = "https://staking.rndrandigital.com";
const REGISTER_URL = `${DOMAIN}/register.html`;

// Small fields only
const FIELDS = ['name', 'username', 'email', 'referralCode', 'createdAt', 'banned',
    'teamBusiness', 'totalReferrals', 'teamStructure'];
const PENDING_EMAIL_KEY = (uid) => `rnd_pending_email_${uid}`;

const $ = (id) => document.getElementById(id);
let currentUser = null;
let profile = null;
let busy = false;

// ============================================================
// Helpers
// ============================================================
function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const money = (v) => '$' + num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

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
    while (c.children.length >= 3) c.firstElementChild.remove();
    c.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, 5000);
}

function setBtn(btn, loading, html) {
    if (!btn) return;
    if (loading) {
        btn.dataset.html = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm"></span> ${html || 'Please wait...'}`;
    } else {
        btn.disabled = false;
        if (btn.dataset.html) btn.innerHTML = btn.dataset.html;
    }
}

function showMsg(id, text, type = 'error') {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'form-msg' + (text ? ' show ' + type : '');
}

function authError(err) {
    const code = err && err.code ? err.code : '';
    const map = {
        'auth/wrong-password': 'Current password is incorrect.',
        'auth/invalid-credential': 'Current password is incorrect.',
        'auth/invalid-login-credentials': 'Current password is incorrect.',
        'auth/too-many-requests': 'Too many attempts. Please try again later.',
        'auth/network-request-failed': 'Network error. Check your internet.',
        'auth/email-already-in-use': 'This email is already used by another account.',
        'auth/invalid-email': 'Please enter a valid email address.',
        'auth/requires-recent-login': 'For security, please log out, log in again and retry.',
        'auth/weak-password': 'Password is too weak.',
        'auth/operation-not-allowed': 'Email change is not enabled. Please contact support.',
        'auth/missing-password': 'Enter your current login password.'
    };
    return map[code] || 'Something went wrong. Please try again.';
}

async function reauth(password) {
    const cred = EmailAuthProvider.credential(currentUser.email, password);
    await reauthenticateWithCredential(currentUser, cred);
}

async function copyText(text, label) {
    try {
        await navigator.clipboard.writeText(text);
        showToast(`${label} copied!`, 'success');
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); showToast(`${label} copied!`, 'success'); }
        catch { showToast('Copy failed. Please copy manually.', 'error'); }
        ta.remove();
    }
}

// Same rules as register.js
const PW_RULES = {
    len: (p) => p.length >= 8,
    upper: (p) => /[A-Z]/.test(p),
    lower: (p) => /[a-z]/.test(p),
    num: (p) => /\d/.test(p),
    sym: (p) => /[^A-Za-z0-9\s]/.test(p),
    space: (p) => p.length > 0 && !/\s/.test(p)
};
function checkPassword(p) {
    const r = {}; let ok = true;
    for (const [k, fn] of Object.entries(PW_RULES)) { r[k] = fn(p); if (!r[k]) ok = false; }
    r.allOk = ok;
    return r;
}

function cleanName(v) {
    return String(v || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
}

// ============================================================
// Data
// ============================================================
async function loadProfile(uid) {
    const snaps = await Promise.all(FIELDS.map((f) => get(ref(db, `users/${uid}/${f}`))));
    if (!snaps.some((s) => s.exists())) return null;
    const p = {};
    FIELDS.forEach((f, i) => { p[f] = snaps[i].val(); });
    return p;
}

// Real numbers from the packages (same rules as Dashboard / Invoice)
async function loadPackageStats(uid) {
    const snap = await get(ref(db, `users/${uid}/packages`));
    let stake = 0, active = 0;
    if (snap.exists()) {
        for (const p of Object.values(snap.val() || {})) {
            if (!p || typeof p !== 'object') continue;
            const st = String(p.status || '').toLowerCase();
            if (st === 'active') active++;
            if ((st === 'active' || st === 'completed') && p.refunded !== true) stake += num(p.totalAmount ?? p.usdtAmount);
        }
    }
    return { stake: Math.round(stake * 100) / 100, active };
}

// Real direct referrals (same way as the Referrals page)
async function loadDirectCount(uid) {
    const level1 = num((profile.teamStructure || {}).level1);
    try {
        const dr = (await get(ref(db, `users/${uid}/directReferrals`))).val();
        const n = dr && typeof dr === 'object' ? Object.values(dr).filter((v) => v && typeof v === 'object').length : 0;
        if (n > 0 && n >= level1) return n;
        // old accounts: list missing → search who has me as sponsor (code and uid)
        const code = profile.referralCode || uid;
        const keys = new Set();
        const search = async (v) => {
            const s = await get(query(ref(db, 'users'), orderByChild('referredBy'), equalTo(v)));
            s.forEach((c) => { if (c.key !== uid) keys.add(c.key); });
        };
        await search(code);
        if (code !== uid) await search(uid);
        return Math.max(keys.size, n);
    } catch (e) {
        console.warn('Direct count fallback:', e);
        return level1;
    }
}

async function loadSecurity(uid) {
    const [pin, addr] = await Promise.all([
        get(ref(db, `users/${uid}/pinSet`)),
        get(ref(db, `users/${uid}/withdrawalSettings/savedAddress`))
    ].map((p) => p.catch(() => null)));
    return {
        pin: !!(pin && pin.exists() && pin.val() === true),
        address: addr && addr.exists() ? String(addr.val() || '') : ''
    };
}

// Firebase login email changed (after clicking the verify link) → keep database in step
async function syncEmail(uid) {
    // pick up an email change that was confirmed from the link (fresh login data)
    try { await currentUser.reload(); await currentUser.getIdToken(true); } catch (e) { /* offline → try next time */ }
    const authEmail = (currentUser.email || '').trim();
    try {
        const pending = localStorage.getItem(PENDING_EMAIL_KEY(uid));
        if (pending && pending.toLowerCase() === authEmail.toLowerCase()) {
            localStorage.removeItem(PENDING_EMAIL_KEY(uid));
            showToast('Your new email is now active.', 'success');
        }
    } catch (_) {}
    if (!authEmail) return;
    if (String(profile.email || '').toLowerCase() === authEmail.toLowerCase()) return;
    try {
        await update(ref(db, `users/${uid}`), { email: authEmail, emailSyncedAt: Date.now() });
        profile.email = authEmail;
    } catch (e) { console.warn('Email sync skipped:', e); }
}

// ============================================================
// Render
// ============================================================
function render(sec, stats, direct) {
    const uid = currentUser.uid;
    const name = profile.name || currentUser.displayName || 'User';
    const code = profile.referralCode || '';
    const rank = rankByBusiness(profile.teamBusiness);
    const ts = profile.teamStructure || {};
    const team = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].reduce((a, n) => a + num(ts['level' + n]), 0) || num(profile.totalReferrals);
    const joined = profile.createdAt ? new Date(profile.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
    const link = code ? `${REGISTER_URL}?ref=${encodeURIComponent(code)}` : '';
    const verified = currentUser.emailVerified === true;
    const masked = sec.address ? sec.address.slice(0, 6) + '…' + sec.address.slice(-4) : '';

    const secRow = (ok, icon, title, okText, noText, href, cta) => `
        <div class="sec-row ${ok ? 'ok' : 'warn'}">
            <div class="sec-ico"><i class="bi ${icon}"></i></div>
            <div class="sec-main"><div class="sec-title">${title}</div><div class="sec-sub">${ok ? okText : noText}</div></div>
            ${href ? `<a class="sec-cta" href="${href}">${cta}</a>` : `<span class="sec-badge">${ok ? 'Active' : 'Pending'}</span>`}
        </div>`;

    $('profileContent').innerHTML = `
    <section class="pf-hero card-glass">
        <div class="pf-avatar" id="pfAvatar"></div>
        <div class="pf-id">
            <h2 class="pf-name" id="pfName"></h2>
            <div class="pf-meta">
                <span class="pf-rank">${rank.icon} ${escapeHtml(rank.rank)}</span>
                <span><i class="bi bi-calendar3"></i> Joined ${escapeHtml(joined)}</span>
                ${profile.banned === true || profile.banned === 'true' ? '<span class="pf-banned"><i class="bi bi-slash-circle"></i> Blocked</span>' : ''}
            </div>
        </div>
    </section>

    <section class="pf-stats">
        <div class="pf-stat"><span>Total Stake</span><strong>${money(stats.stake)}</strong></div>
        <div class="pf-stat"><span>Active Packages</span><strong>${num(stats.active)}</strong></div>
        <div class="pf-stat"><span>Direct Referrals</span><strong>${direct}</strong></div>
        <div class="pf-stat"><span>Team Business</span><strong>${money(profile.teamBusiness)}</strong></div>
    </section>

    <section class="pf-grid">
        <div class="pf-col">
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-person-vcard"></i>Account IDs</h2></div>
                <div class="id-row"><div><span class="id-label">User ID</span><code>${escapeHtml(uid)}</code></div><button type="button" class="copy-btn" data-copy="${escapeHtml(uid)}" data-label="User ID"><i class="bi bi-clipboard"></i></button></div>
                <div class="id-row"><div><span class="id-label">Referral Code</span><code>${escapeHtml(code || '—')}</code></div>${code ? `<button type="button" class="copy-btn" data-copy="${escapeHtml(code)}" data-label="Referral code"><i class="bi bi-clipboard"></i></button>` : ''}</div>
                ${link ? `<div class="id-row"><div><span class="id-label">Referral Link</span><code>${escapeHtml(link)}</code></div><button type="button" class="copy-btn" data-copy="${escapeHtml(link)}" data-label="Referral link"><i class="bi bi-clipboard"></i></button></div>` : ''}
                <div class="id-row"><div><span class="id-label">Team Members (all levels)</span><code>${team}</code></div></div>
            </div>

            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-shield-check"></i>Security Status</h2></div>
                ${secRow(verified, 'bi-envelope-check', 'Email verified', 'Your email is verified.', 'Email not verified yet.', null)}
                <div class="sec-row ${sec.pin ? 'ok' : 'warn'}">
                    <div class="sec-ico"><i class="bi bi-shield-lock"></i></div>
                    <div class="sec-main"><div class="sec-title">Security PIN (8 digits)</div><div class="sec-sub">${sec.pin ? 'Set — needed for every Withdraw and Transfer.' : 'Not set yet.'}</div></div>
                    ${sec.pin
                        ? '<span style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end"><button type="button" class="sec-cta" style="border:0;cursor:pointer;font-family:inherit" id="pinChangeBtn">Change PIN</button><button type="button" class="sec-cta" style="border:0;cursor:pointer;font-family:inherit" id="pinForgotBtn">Forgot PIN</button></span>'
                        : '<button type="button" class="sec-cta" style="border:0;cursor:pointer;font-family:inherit" id="pinSetBtn">Set PIN</button>'}
                </div>
                ${secRow(!!sec.address, 'bi-wallet2', 'Withdrawal address', 'Saved: ' + escapeHtml(masked), 'No address saved yet.', 'withdrawal.html', 'Open')}
            </div>
        </div>

        <div class="pf-col">
            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-pencil-square"></i>Edit Name</h2></div>
                <form id="nameForm" novalidate>
                    <label class="form-label" for="profileName">Full Name</label>
                    <input type="text" id="profileName" class="form-control-custom" maxlength="50" autocomplete="name" placeholder="Your full name">
                    <span class="form-hint">2–50 characters. Shown to your team and on transfers.</span>
                    <div class="form-msg" id="nameMsg" role="alert"></div>
                    <button type="submit" class="btn-primary-custom pf-btn" id="saveNameBtn"><i class="bi bi-save"></i> Save Name</button>
                </form>
            </div>

            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-envelope"></i>Email Address</h2></div>
                <div class="cur-email"><span>Current email</span><strong id="curEmail"></strong>${verified ? '<span class="vbadge ok">Verified</span>' : '<span class="vbadge">Not verified</span>'}</div>
                <div class="form-msg info" id="pendingEmail" role="status"></div>
                <form id="emailForm" novalidate>
                    <label class="form-label" for="newEmail">New Email</label>
                    <input type="email" id="newEmail" class="form-control-custom" autocomplete="email" placeholder="new@email.com">
                    <label class="form-label" for="emailPassword" style="margin-top:12px">Current Login Password</label>
                    <div class="pwd-wrap"><input type="password" id="emailPassword" class="form-control-custom" autocomplete="current-password" placeholder="Your login password"><button type="button" class="pwd-eye" data-eye="emailPassword" aria-label="Show password"><i class="bi bi-eye"></i></button></div>
                    <span class="form-hint">We send a link to the new email. Your email changes only after you click it, then log in again with the new email.</span>
                    <div class="form-msg" id="emailMsg" role="alert"></div>
                    <button type="submit" class="btn-primary-custom pf-btn" id="emailBtn"><i class="bi bi-envelope-arrow-up"></i> Send Verification Link</button>
                </form>
            </div>

            <div class="card-glass">
                <div class="section-head"><h2><i class="bi bi-lock"></i>Change Login Password</h2></div>
                <form id="pwForm" novalidate>
                    <label class="form-label" for="curPassword">Current Password</label>
                    <div class="pwd-wrap"><input type="password" id="curPassword" class="form-control-custom" autocomplete="current-password" placeholder="Current password"><button type="button" class="pwd-eye" data-eye="curPassword" aria-label="Show password"><i class="bi bi-eye"></i></button></div>
                    <label class="form-label" for="newPassword" style="margin-top:12px">New Password</label>
                    <div class="pwd-wrap"><input type="password" id="newPassword" class="form-control-custom" autocomplete="new-password" placeholder="New strong password"><button type="button" class="pwd-eye" data-eye="newPassword" aria-label="Show password"><i class="bi bi-eye"></i></button></div>
                    <ul class="pw-rules" id="pwRules">
                        <li data-rule="len"><i class="bi bi-circle"></i>8+ characters</li>
                        <li data-rule="upper"><i class="bi bi-circle"></i>Uppercase</li>
                        <li data-rule="lower"><i class="bi bi-circle"></i>Lowercase</li>
                        <li data-rule="num"><i class="bi bi-circle"></i>Number</li>
                        <li data-rule="sym"><i class="bi bi-circle"></i>Symbol</li>
                        <li data-rule="space"><i class="bi bi-circle"></i>No spaces</li>
                    </ul>
                    <label class="form-label" for="newPassword2">Confirm New Password</label>
                    <div class="pwd-wrap"><input type="password" id="newPassword2" class="form-control-custom" autocomplete="new-password" placeholder="Re-enter new password"><button type="button" class="pwd-eye" data-eye="newPassword2" aria-label="Show password"><i class="bi bi-eye"></i></button></div>
                    <div class="form-msg" id="pwMsg" role="alert"></div>
                    <button type="submit" class="btn-primary-custom pf-btn" id="pwBtn"><i class="bi bi-shield-lock"></i> Update Password</button>
                    <button type="button" class="link-btn" id="resetLinkBtn"><i class="bi bi-envelope"></i> Forgot current password? Email me a reset link</button>
                </form>
            </div>
        </div>
    </section>`;

    // Text set safely (no HTML)
    $('pfName').textContent = name;
    $('pfAvatar').textContent = (name.trim().charAt(0) || 'U').toUpperCase();
    $('profileName').value = name;
    $('curEmail').textContent = currentUser.email || profile.email || '—';
    showPendingEmail();

    bindForms();
}

function showPendingEmail() {
    const el = $('pendingEmail');
    if (!el) return;
    let pending = '';
    try { pending = localStorage.getItem(PENDING_EMAIL_KEY(currentUser.uid)) || ''; } catch (_) {}
    if (pending && pending.toLowerCase() !== String(currentUser.email || '').toLowerCase()) {
        el.textContent = `Waiting for confirmation: open the link we sent to ${pending}. Until then you keep logging in with your current email.`;
        el.classList.add('show');
    } else {
        el.textContent = '';
        el.classList.remove('show');
    }
}

function fillSidebar() {
    const name = profile.name || 'User';
    if ($('sidebarName')) $('sidebarName').textContent = name;
    if ($('sidebarUserId')) $('sidebarUserId').textContent = 'ID: ' + currentUser.uid;
    if ($('sidebarAvatar')) $('sidebarAvatar').textContent = (String(name).trim().charAt(0) || 'U').toUpperCase();
    const badge = $('referralBadge');
    if (badge) badge.textContent = num((profile.teamStructure || {}).level1) || num(profile.totalReferrals);
}

// ============================================================
// Forms
// ============================================================
function bindForms() {
    document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, b.dataset.label)));
    document.querySelectorAll('[data-eye]').forEach((b) => b.addEventListener('click', () => {
        const inp = $(b.dataset.eye);
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        b.querySelector('i').className = 'bi ' + (show ? 'bi-eye-slash' : 'bi-eye');
    }));

    // ---------- Name ----------
    $('nameForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const newName = cleanName($('profileName').value);
        showMsg('nameMsg', '');
        if (newName.length < 2 || newName.length > 50) return showMsg('nameMsg', 'Name must be 2–50 characters.');
        if (newName === (profile.name || '')) return showMsg('nameMsg', 'No change to save.', 'info');
        busy = true;
        const btn = $('saveNameBtn');
        setBtn(btn, true, 'Saving...');
        try {
            await update(ref(db, `users/${currentUser.uid}`), { name: newName, nameUpdatedAt: Date.now() });
            try { await updateProfile(currentUser, { displayName: newName }); } catch (err) { console.warn('displayName skipped:', err); }
            profile.name = newName;
            $('pfName').textContent = newName;
            $('pfAvatar').textContent = newName.charAt(0).toUpperCase();
            $('profileName').value = newName;
            fillSidebar();
            showMsg('nameMsg', 'Name updated.', 'success');
            showToast('Name updated!', 'success');
        } catch (err) {
            console.error('Name save error:', err);
            showMsg('nameMsg', 'Could not save. Check your internet and try again.');
        } finally { busy = false; setBtn(btn, false); }
    });

    // ---------- Email ----------
    $('emailForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const newEmail = $('newEmail').value.trim().toLowerCase();
        const pass = $('emailPassword').value;
        showMsg('emailMsg', '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(newEmail)) return showMsg('emailMsg', 'Please enter a valid email address.');
        if (newEmail === String(currentUser.email || '').toLowerCase()) return showMsg('emailMsg', 'This is already your email.');
        if (!pass) return showMsg('emailMsg', 'Enter your current login password.');
        busy = true;
        const btn = $('emailBtn');
        setBtn(btn, true, 'Sending...');
        try {
            await reauth(pass);
            await verifyBeforeUpdateEmail(currentUser, newEmail);
            try { localStorage.setItem(PENDING_EMAIL_KEY(currentUser.uid), newEmail); } catch (_) {}
            showPendingEmail();
            $('emailPassword').value = '';
            $('newEmail').value = '';
            showMsg('emailMsg', `Link sent to ${newEmail}. Open it to confirm, then log in again with the new email.`, 'success');
            showToast('Verification link sent!', 'success');
        } catch (err) {
            console.error('Email change error:', err);
            showMsg('emailMsg', authError(err));
        } finally { busy = false; setBtn(btn, false); }
    });

    // ---------- Password ----------
    const newPw = $('newPassword');
    const paintRules = () => {
        const r = checkPassword(newPw.value);
        document.querySelectorAll('#pwRules li').forEach((li) => {
            const ok = !!r[li.dataset.rule];
            li.classList.toggle('ok', ok);
            li.querySelector('i').className = 'bi ' + (ok ? 'bi-check-circle-fill' : 'bi-circle');
        });
    };
    newPw.addEventListener('input', paintRules);

    $('pwForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const cur = $('curPassword').value;
        const np = newPw.value;
        const np2 = $('newPassword2').value;
        showMsg('pwMsg', '');
        if (!cur) return showMsg('pwMsg', 'Enter your current password.');
        if (!checkPassword(np).allOk) return showMsg('pwMsg', 'New password does not meet all the rules.');
        if (np !== np2) return showMsg('pwMsg', 'New passwords do not match.');
        if (np === cur) return showMsg('pwMsg', 'New password must be different from the current one.');
        busy = true;
        const btn = $('pwBtn');
        setBtn(btn, true, 'Updating...');
        try {
            await reauth(cur);
            await updatePassword(currentUser, np);
            ['curPassword', 'newPassword', 'newPassword2'].forEach((id) => { $(id).value = ''; });
            paintRules();
            showMsg('pwMsg', 'Password updated. Use the new password next time you log in.', 'success');
            showToast('Login password updated!', 'success');
        } catch (err) {
            console.error('Password change error:', err);
            showMsg('pwMsg', authError(err));
        } finally { busy = false; setBtn(btn, false); }
    });

    $('resetLinkBtn').addEventListener('click', async () => {
        if (busy || !currentUser.email) return;
        busy = true;
        const btn = $('resetLinkBtn');
        btn.disabled = true;
        try {
            await sendPasswordResetEmail(auth, currentUser.email);
            showMsg('pwMsg', `Reset link sent to ${currentUser.email}. Check inbox and spam.`, 'success');
        } catch (err) {
            showMsg('pwMsg', authError(err));
        } finally {
            busy = false;
            setTimeout(() => { btn.disabled = false; }, 30000);   // no spamming
        }
    });
}

// ============================================================
// Init
// ============================================================
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.replace('login.html'); return; }
    if (currentUser) return;
    currentUser = user;
    try {
        profile = await loadProfile(user.uid);
        if (!profile) { window.location.replace('dashboard.html'); return; }
        if (profile.banned === true || profile.banned === 'true') {
            showToast('Your account is blocked. Please contact support.', 'error');
            try { await signOut(auth); } catch (_) {}
            setTimeout(() => window.location.replace('login.html'), 1500);
            return;
        }
        fillSidebar();
        await syncEmail(user.uid);
        const [sec, stats, direct] = await Promise.all([
            loadSecurity(user.uid),
            loadPackageStats(user.uid).catch(() => ({ stake: 0, active: 0 })),
            loadDirectCount(user.uid)
        ]);
        const badge = $('referralBadge');
        if (badge) badge.textContent = direct;
        render(sec, stats, direct);
        // Security PIN buttons (server does the work)
        if (!pinKit) pinKit = createPinKit({ auth, db, fns, toast: showToast });
        const bindPin = () => {
            $('pinChangeBtn')?.addEventListener('click', () => pinKit.openChange());
            $('pinForgotBtn')?.addEventListener('click', () => pinKit.openForgot());
            $('pinSetBtn')?.addEventListener('click', async () => { if (await pinKit.ensureSetup({ mandatory: false })) location.reload(); });
        };
        bindPin();
    } catch (error) {
        console.error('Error loading profile:', error);
        $('profileContent').innerHTML = `
            <div class="card-glass state-box">
                <i class="bi bi-wifi-off"></i>
                <h4>Could not load your profile</h4>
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

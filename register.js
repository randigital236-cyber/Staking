// ============================================================
// RND STAKING - REGISTER.JS (v6.1, 22 Dec 2026)
//
// v6.1: if the admin's level setting is missing or bad, the new member is
//       counted on 10 levels (same default as the server v3.9:
//       8/4/2/1/1/1/1/1/0.5/0.5). With a valid admin setting nothing changed.
//
// v6: after a successful registration a small line is written to
//     adminFeed (uid, type 'register', time) so the admin panel
//     shows the new member live. If that write fails, registration
//     is NOT affected. Nothing else changed (team levels 5–10 from
//     the admin panel stay exactly as in v5).
//
// v5: Team levels follow the admin panel (Business Settings →
//     Referral Commission Levels, settings/commission/levels).
//     A new member is counted in his uplines' team up to that many
//     levels (never less than the old 5, never more than 10).
//     Admin sets 10 levels → the new member is counted on levels 1–10.
//     Same checks as the server; a bad/missing setting → 5 levels.
//     Nothing else changed (same fields, same counters, same rollback).
//
// v4 (2026 redesign):
// What changed vs. v3:
// - Firebase cost: referrer + upline lookups now read only small
//   fields (referralCode / referredBy) instead of downloading each
//   upline member's WHOLE user record. Index lookups
//   (referralCodes / usernames) are tried before any query.
// - Password rule bug fixed: v3 rejected valid symbols such as
//   "_" "-" "." "+" etc. Any symbol is now accepted (no spaces).
// - Live password checklist + confirm-password hint.
// - Referral code from a ?ref= link is remembered for this browser
//   session, so it is not lost if the visitor opens other pages first.
// - New accounts also get swapWallet: 0 (for the new Swap Wallet)
//   and a referralCodes/{code} index entry (cheap future lookups).
// - Same Firebase project, same user fields, same upline counters,
//   same rollback (auth user deleted if the database write fails).
// ============================================================

import { initializeApp } from "firebase/app";
import { getAuth, createUserWithEmailAndPassword, updateProfile, deleteUser } from "firebase/auth";
import { getDatabase, ref, get, update, query, orderByChild, equalTo, limitToFirst, increment } from "firebase/database";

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

const DEFAULT_LEVELS = 5;      // old fixed depth (kept as the minimum)
const HARD_MAX_LEVELS = 10;    // admin panel allows up to 10 levels
const FALLBACK_LEVELS = 10;    // v6.1: no / bad admin setting → 10 levels (server default)
const REF_STORAGE_KEY = 'rnd_ref_code';
const DASHBOARD_URL = 'dashboard.html';
const BTN_IDLE_HTML = '<span class="btn-text">Create Account <i class="bi bi-arrow-right"></i></span>';
const BTN_BUSY_HTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Creating Account...';
const BTN_DONE_HTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Opening dashboard...';

const $ = (id) => document.getElementById(id);

// ============================================================
// TOAST SYSTEM (plain text only = XSS safe)
// ============================================================
function showToast(message, type = 'success') {
    const container = $('toastContainer');
    if (!container) return;

    const icons = {
        success: 'bi-check-circle-fill text-success',
        error: 'bi-exclamation-triangle-fill text-danger',
        info: 'bi-info-circle-fill text-info'
    };
    const kind = icons[type] ? type : 'info';

    const toast = document.createElement('div');
    toast.className = `toast-custom ${kind}`;
    toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');

    const icon = document.createElement('i');
    icon.className = 'bi ' + icons[kind];
    icon.setAttribute('aria-hidden', 'true');

    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = String(message);

    toast.appendChild(icon);
    toast.appendChild(msg);
    while (container.children.length >= 3) container.firstElementChild.remove();
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateX(30px)';
        setTimeout(() => toast.remove(), 300);
    }, 6000);
}

// ============================================================
// HELPERS
// ============================================================
function sanitizeName(raw) {
    return (raw || '')
        .replace(/[<>"'`\\]/g, '')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
}

function isValidFirebaseKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 128 && !/[.#$\[\]\/]/.test(key);
}

function extractRefCode(raw) {
    let value = (raw || '').trim();
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) {
        try {
            const u = new URL(value);
            const r = u.searchParams.get('ref');
            if (r) value = r.trim();
        } catch (_) { /* ignore */ }
    }
    return value.slice(0, 128);
}

function appError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function safeStorageGet(key) {
    try { return sessionStorage.getItem(key) || ''; } catch (_) { return ''; }
}
function safeStorageSet(key, val) {
    try { sessionStorage.setItem(key, val); } catch (_) { /* ignore */ }
}
function safeStorageRemove(key) {
    try { sessionStorage.removeItem(key); } catch (_) { /* ignore */ }
}

// ============================================================
// PASSWORD RULES
// (same strength as before: 8+ chars, upper, lower, number, symbol.
//  Bug fix: ANY symbol is accepted now, spaces are not.)
// ============================================================
const PW_RULES = {
    len:   (p) => p.length >= 8,
    upper: (p) => /[A-Z]/.test(p),
    lower: (p) => /[a-z]/.test(p),
    num:   (p) => /\d/.test(p),
    sym:   (p) => /[^A-Za-z0-9\s]/.test(p),
    space: (p) => p.length > 0 && !/\s/.test(p)
};

function checkPassword(p) {
    const result = {};
    let passed = 0;
    for (const [key, fn] of Object.entries(PW_RULES)) {
        result[key] = fn(p);
        if (result[key]) passed++;
    }
    result.allOk = passed === Object.keys(PW_RULES).length;
    result.passed = passed;
    return result;
}

function renderPasswordState() {
    const p = $('regPassword')?.value || '';
    const r = checkPassword(p);

    document.querySelectorAll('#pwRules li').forEach((li) => {
        const ok = !!r[li.dataset.rule];
        li.classList.toggle('ok', ok);
        const i = li.querySelector('i');
        if (i) i.className = 'bi ' + (ok ? 'bi-check-circle-fill' : 'bi-circle');
    });

    const meter = $('pwMeter');
    if (meter) {
        let score = 0;
        if (p.length) score = r.allOk ? 4 : Math.max(1, Math.min(3, Math.floor(r.passed / 2)));
        meter.dataset.score = String(score);
    }

    const input = $('regPassword');
    if (input) {
        input.classList.toggle('is-valid', r.allOk);
        input.classList.toggle('is-invalid', p.length > 0 && !r.allOk && document.activeElement !== input);
    }
    renderConfirmState();
}

function renderConfirmState() {
    const p = $('regPassword')?.value || '';
    const c = $('regConfirmPassword')?.value || '';
    const hint = $('confirmHint');
    const input = $('regConfirmPassword');
    if (!hint || !input) return;

    if (!c) {
        hint.textContent = '';
        hint.className = 'field-hint';
        input.classList.remove('is-valid', 'is-invalid');
        return;
    }
    const match = p === c;
    hint.textContent = match ? 'Passwords match' : 'Passwords do not match';
    hint.className = 'field-hint ' + (match ? 'ok' : 'error');
    input.classList.toggle('is-valid', match);
    input.classList.toggle('is-invalid', !match);
}

$('regPassword')?.addEventListener('input', renderPasswordState);
$('regPassword')?.addEventListener('blur', renderPasswordState);
$('regConfirmPassword')?.addEventListener('input', renderConfirmState);

// ============================================================
// PASSWORD TOGGLES
// ============================================================
function bindToggle(btnId, inputId) {
    const btn = $(btnId);
    const input = $(inputId);
    if (!btn || !input) return;
    btn.addEventListener('click', () => {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.innerHTML = show ? '<i class="bi bi-eye-slash"></i>' : '<i class="bi bi-eye"></i>';
        btn.setAttribute('aria-label', (show ? 'Hide' : 'Show') + (inputId === 'regPassword' ? ' password' : ' confirm password'));
    });
}
bindToggle('togglePassword', 'regPassword');
bindToggle('toggleConfirmPassword', 'regConfirmPassword');

// ============================================================
// REFERRAL FROM URL (remembered for this browser session)
// ============================================================
let referralCodeFromURL = '';
const refInput = $('regRef');

function setReferralNotice(text, state) {
    const notice = $('referralNotice');
    const noticeText = $('referralNoticeText');
    if (noticeText) noticeText.textContent = text;
    if (notice) notice.className = 'referral-notice' + (state ? ' ' + state : '');
}

(function initReferral() {
    const urlRef = extractRefCode(new URLSearchParams(window.location.search).get('ref') || '');
    if (urlRef) {
        referralCodeFromURL = urlRef;
        safeStorageSet(REF_STORAGE_KEY, urlRef);
    } else {
        referralCodeFromURL = extractRefCode(safeStorageGet(REF_STORAGE_KEY));
    }

    if (referralCodeFromURL && refInput) {
        refInput.value = referralCodeFromURL;
        setReferralNotice('Referral code auto-filled from your invite link.', 'active');
    }
})();

refInput?.addEventListener('input', function () {
    const val = extractRefCode(this.value);
    if (val) {
        setReferralNotice('Referral code: ' + val + ' (checked when you create the account)', 'active');
    } else {
        setReferralNotice("Enter referrer's User ID if you have one", '');
    }
});

// ============================================================
// REFERRER LOOKUP (small reads only)
// Returns the referrer's uid, or null if not found.
// Order: direct uid → referralCodes index → usernames index →
//        indexed query (rare fallback, same as old behaviour).
// ============================================================
async function readSmall(path) {
    const snap = await get(ref(db, path));
    return snap.exists() ? snap.val() : null;
}

async function uidExists(uid) {
    if (!isValidFirebaseKey(uid)) return false;
    const [code, savedUid, email] = await Promise.all([
        readSmall(`users/${uid}/referralCode`),
        readSmall(`users/${uid}/uid`),
        readSmall(`users/${uid}/email`)
    ]);
    return code !== null || savedUid !== null || email !== null;
}

async function resolveUid(identifier) {
    const id = (identifier || '').trim();
    if (!id) return null;

    const candidates = [id];
    if (id.toUpperCase() !== id) candidates.push(id.toUpperCase());

    // 1. Direct uid (current referral codes are uids)
    if (await uidExists(id)) return id;

    // 2. referralCodes/{code} → uid  and  usernames/{name} → uid
    for (const c of candidates) {
        if (!isValidFirebaseKey(c)) continue;
        const [byCode, byName] = await Promise.all([
            readSmall(`referralCodes/${c}`),
            readSmall(`usernames/${c}`)
        ]);
        for (const mapped of [byCode, byName]) {
            if (typeof mapped === 'string' && await uidExists(mapped)) return mapped;
        }
    }

    // 3. Rare fallback: indexed queries (limited to 1 result)
    const usersRef = ref(db, 'users');
    for (const c of candidates) {
        const snap = await get(query(usersRef, orderByChild('referralCode'), equalTo(c), limitToFirst(1)));
        if (snap.exists()) return Object.keys(snap.val())[0];
    }
    const unameSnap = await get(query(usersRef, orderByChild('username'), equalTo(id), limitToFirst(1)));
    if (unameSnap.exists()) return Object.keys(unameSnap.val())[0];

    // 4. Last resort for unusual old records that have none of the small fields
    if (isValidFirebaseKey(id)) {
        const full = await get(ref(db, `users/${id}`));
        if (full.exists()) return id;
    }

    return null;
}

// How many upline levels count this new member in their team:
// the admin's commission levels (same checks as the server), min 5, max 10.
async function readTeamDepth() {
    try {
        const raw = await readSmall('settings/commission/levels');
        let arr = Array.isArray(raw) ? raw
            : (raw && typeof raw === 'object') ? Object.keys(raw).sort((a, b) => a - b).map((k) => raw[k]) : null;
        if (!arr || !arr.length || arr.length > HARD_MAX_LEVELS) return FALLBACK_LEVELS;
        arr = arr.map(Number);
        if (arr.some((v) => !Number.isFinite(v) || v < 0 || v > 50)) return FALLBACK_LEVELS;
        const total = arr.reduce((a, v) => a + v, 0);
        if (!(total > 0) || total > 60) return FALLBACK_LEVELS;
        return Math.max(DEFAULT_LEVELS, Math.min(HARD_MAX_LEVELS, arr.length));
    } catch (e) {
        console.warn('Team levels setting not readable, using 10:', e);
        return FALLBACK_LEVELS;
    }
}

// Builds the upline (up to maxLevels) reading only referredBy of each member.
async function buildUplineChain(firstUid, newUid, maxLevels = DEFAULT_LEVELS) {
    const chain = [firstUid];
    const visited = new Set([newUid, firstUid]);
    let currentUid = firstUid;

    while (chain.length < maxLevels) {
        const nextId = await readSmall(`users/${currentUid}/referredBy`);
        if (!nextId || typeof nextId !== 'string') break;

        const nextUid = await resolveUid(nextId);
        if (!nextUid) {
            console.warn('⚠️ Upline not found, chain stops at level', chain.length, '| id:', nextId);
            break;
        }
        if (visited.has(nextUid)) {
            console.warn('⚠️ Loop detected in referral chain, stopping');
            break;
        }
        visited.add(nextUid);
        chain.push(nextUid);
        currentUid = nextUid;
    }
    return chain;
}

// ============================================================
// REGISTRATION SUBMIT
// ============================================================
let isSubmitting = false;
const registerBtn = $('registerBtn');

function resetButton() {
    isSubmitting = false;
    if (registerBtn) {
        registerBtn.disabled = false;
        registerBtn.innerHTML = BTN_IDLE_HTML;
    }
}

function fail(message, focusId) {
    showToast(message, 'error');
    if (focusId) $(focusId)?.focus();
}

$('registerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmitting) return;

    const name = sanitizeName($('regName')?.value);
    const email = ($('regEmail')?.value || '').trim().toLowerCase();
    const pass = $('regPassword')?.value || '';
    const confirmPass = $('regConfirmPassword')?.value || '';
    const typedRef = extractRefCode(refInput?.value);

    // ---------- VALIDATIONS ----------
    if (!name || name.length < 2) return fail('Please enter your full name.', 'regName');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.', 'regEmail');

    const pw = checkPassword(pass);
    if (!pw.allOk) {
        renderPasswordState();
        return fail('Password must be at least 8 characters with 1 uppercase, 1 lowercase, 1 number and 1 symbol, and no spaces.', 'regPassword');
    }
    if (pass !== confirmPass) {
        renderConfirmState();
        return fail('Passwords do not match.', 'regConfirmPassword');
    }

    // ---------- REGISTRATION PROCESS ----------
    isSubmitting = true;
    if (registerBtn) {
        registerBtn.disabled = true;
        registerBtn.innerHTML = BTN_BUSY_HTML;
    }

    let createdUser = null;

    try {
        // 1. Create the Firebase Auth account
        //    (database reads need a signed-in user, so the referrer is
        //     checked right after; on any problem the account is rolled back)
        const cred = await createUserWithEmailAndPassword(auth, email, pass);
        createdUser = cred.user;
        const uid = cred.user.uid;

        try {
            await updateProfile(cred.user, { displayName: name });
        } catch (profileErr) {
            console.warn('updateProfile failed (non-fatal):', profileErr);
        }

        // 2. Resolve referrer and upline (small reads only)
        const teamDepth = await readTeamDepth();   // 5–10, from the admin panel
        const finalRefCode = typedRef || '';
        let chain = [];
        let referredByValue = '';

        if (finalRefCode) {
            const referrerUid = await resolveUid(finalRefCode);
            if (!referrerUid) {
                throw appError('app/invalid-referral', 'Referral code not found. Please check it or leave it empty.');
            }
            if (referrerUid === uid) {
                throw appError('app/invalid-referral', 'You cannot refer yourself.');
            }
            chain = await buildUplineChain(referrerUid, uid, teamDepth);
            // Same value as before: the referrer's referralCode, else the uid
            const refCode = await readSmall(`users/${referrerUid}/referralCode`);
            referredByValue = (typeof refCode === 'string' && refCode) ? refCode : referrerUid;
        }

        // 3. New user record (same fields as before + swapWallet)
        const now = Date.now();
        const userData = {
            uid: uid,
            username: uid,
            name: name,
            email: email,
            referralCode: uid,
            referredBy: referredByValue,
            rank: 'Member',
            role: 'user',
            banned: false,
            createdAt: now,
            lastActive: now,
            depositWallet: 0,
            referralWallet: 0,
            rndWallet: 0,
            swapWallet: 0,
            lockedRND: 0,
            releaseWallet: 0,
            totalStake: 0,
            totalReward: 0,
            availableReward: 0,
            totalWithdrawn: 0,
            level1Earnings: 0,
            level2Earnings: 0,
            level3Earnings: 0,
            level4Earnings: 0,
            level5Earnings: 0,
            referralEarnings: 0,
            teamBusiness: 0,
            subscriptions: 0,
            totalReferrals: 0,
            downline: 0,
            teamStructure: Object.fromEntries(Array.from({ length: teamDepth }, (_, i) => [`level${i + 1}`, 0])),
            directReferrals: {},
            packages: {},
            transferHistory: []
        };

        // 4. One atomic multi-path update (all or nothing)
        const updates = {};
        updates[`users/${uid}`] = userData;
        updates[`usernames/${uid}`] = uid;
        updates[`referralCodes/${uid}`] = uid;

        chain.forEach((nodeUid, index) => {
            const level = index + 1;
            const base = `users/${nodeUid}`;

            updates[`${base}/totalReferrals`] = increment(1);
            updates[`${base}/downline`] = increment(1);
            updates[`${base}/teamStructure/level${level}`] = increment(1);

            if (level === 1) {
                updates[`${base}/directReferrals/${uid}`] = {
                    uid: uid,
                    name: name,
                    email: email,
                    joinedAt: now,
                    level: 1
                };
            }
        });

        await update(ref(db), updates);
        console.log(`✅ Registered. Upline levels updated: ${chain.length}`);
        // v6: tell the admin panel (live) — never blocks registration
        try { await update(ref(db), { [`adminFeed/${Date.now()}_${uid.slice(0, 8)}`]: { uid, type: 'register', at: Date.now() } }); } catch (_) {}

        safeStorageRemove(REF_STORAGE_KEY);
        if (registerBtn) registerBtn.innerHTML = BTN_DONE_HTML;
        showToast('Account created successfully! Welcome, ' + name + '!', 'success');

        setTimeout(() => {
            window.location.replace(DASHBOARD_URL);
        }, 1200);

    } catch (err) {
        console.error('❌ Registration Error:', err);

        let rollbackFailed = false;
        if (createdUser) {
            try {
                await deleteUser(createdUser);
            } catch (delErr) {
                rollbackFailed = true;
                console.error('Rollback (delete auth user) failed:', delErr);
            }
        }

        let msg = 'Registration failed. Please try again.';
        let focusId = null;
        if (err.code === 'auth/email-already-in-use') {
            msg = 'This email is already registered. Please sign in instead.';
            focusId = 'regEmail';
        } else if (err.code === 'auth/weak-password') {
            msg = 'Password is too weak. Please choose a stronger password.';
            focusId = 'regPassword';
        } else if (err.code === 'auth/invalid-email') {
            msg = 'Please enter a valid email address.';
            focusId = 'regEmail';
        } else if (err.code === 'auth/too-many-requests') {
            msg = 'Too many attempts. Please wait a few minutes and try again.';
        } else if (err.code === 'auth/network-request-failed') {
            msg = 'Network problem. Please check your internet and try again.';
        } else if (err.code === 'app/invalid-referral') {
            msg = err.message;
            focusId = 'regRef';
            setReferralNotice(err.message, 'error');
        } else if (rollbackFailed) {
            msg = 'Account setup could not be completed. Please try signing in, or contact support.';
        }

        showToast(msg, 'error');
        if (focusId) $(focusId)?.focus();
        resetButton();
    }
});

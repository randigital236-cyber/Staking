// ============================================================
// RND STAKING - REGISTER.JS (v7.2, 31 Dec 2026)
//
// v7.2: clear message when Firebase refuses the new login because the
//       e-mail code is missing / too old (Identity Platform blocking function).
//
// v7.1: privacy (Rules v41) — the referrer check reads only public fields
//       (referralCode, uid); old full-record searches are skipped if the
//       rules do not allow them. Nothing else changed.
//
// v7: a REAL e-mail is needed to create an account (stops bot sign-ups).
//     The member presses "Send code", a 6-digit code comes to the e-mail
//     (server function signupCodeSend), and the code is typed in.
//     After the login is created the server checks the code
//     (signupVerify) and marks the e-mail verified; Firebase Rules v39
//     allow a new member record only for a verified e-mail.
//     Wrong / missing code → the new login is removed again (same
//     rollback as before). Nothing else changed (same fields, same
//     team counters, same referral checks).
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
const signupCodeSendFn = httpsCallable(fns, 'signupCodeSend');
const signupVerifyFn = httpsCallable(fns, 'signupVerify');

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
    const [code, savedUid] = await Promise.all([
        readSmall(`users/${uid}/referralCode`).catch(() => null),
        readSmall(`users/${uid}/uid`).catch(() => null)
    ]);
    return code !== null || savedUid !== null;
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
            readSmall(`referralCodes/${c}`).catch(() => null),
            readSmall(`usernames/${c}`).catch(() => null)
        ]);
        for (const mapped of [byCode, byName]) {
            if (typeof mapped === 'string' && await uidExists(mapped)) return mapped;
        }
    }

    // 3. Rare fallback: indexed queries (limited to 1 result).
    //    v7.1: Rules v41 may refuse these for members → skipped quietly.
    try {
        const usersRef = ref(db, 'users');
        for (const c of candidates) {
            const snap = await get(query(usersRef, orderByChild('referralCode'), equalTo(c), limitToFirst(1)));
            if (snap.exists()) return Object.keys(snap.val())[0];
        }
        const unameSnap = await get(query(usersRef, orderByChild('username'), equalTo(id), limitToFirst(1)));
        if (unameSnap.exists()) return Object.keys(unameSnap.val())[0];
    } catch (_) { /* not allowed → continue */ }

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
// v7: E-MAIL CODE (Send code button)
// ============================================================
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const otpInput = $('regOtp');
const sendCodeBtn = $('sendCodeBtn');
const otpHint = $('otpHint');
const OTP_HINT_IDLE = 'Enter your email, press "Send code" and type the code from your inbox (check Spam too).';
let codeSentTo = '';      // e-mail the last code was sent to
let cooldownTimer = null;
let sendingCode = false;

function setOtpHint(text, kind) {
    if (!otpHint) return;
    otpHint.textContent = text;
    otpHint.classList.toggle('ok', kind === 'ok');
    otpHint.classList.toggle('err', kind === 'err');
}
function startCooldown(sec) {
    clearInterval(cooldownTimer);
    let left = Math.max(1, Math.round(sec || 60));
    if (!sendCodeBtn) return;
    sendCodeBtn.disabled = true;
    sendCodeBtn.textContent = `Resend ${left}s`;
    cooldownTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
            clearInterval(cooldownTimer);
            sendCodeBtn.disabled = false;
            sendCodeBtn.textContent = 'Resend code';
        } else {
            sendCodeBtn.textContent = `Resend ${left}s`;
        }
    }, 1000);
}
function resetCodeState() {
    codeSentTo = '';
    clearInterval(cooldownTimer);
    if (sendCodeBtn) { sendCodeBtn.disabled = false; sendCodeBtn.textContent = 'Send code'; }
    if (otpInput) otpInput.value = '';
    setOtpHint(OTP_HINT_IDLE);
}

otpInput?.addEventListener('input', () => {
    const v = otpInput.value.replace(/\D/g, '').slice(0, 6);
    if (otpInput.value !== v) otpInput.value = v;
});
// Changing the e-mail after a code was sent → a new code is needed
$('regEmail')?.addEventListener('input', () => {
    const now = ($('regEmail').value || '').trim().toLowerCase();
    if (codeSentTo && now !== codeSentTo) resetCodeState();
});

sendCodeBtn?.addEventListener('click', async () => {
    if (sendingCode) return;
    const email = ($('regEmail')?.value || '').trim().toLowerCase();
    if (!email || !EMAIL_RE.test(email)) {
        setOtpHint('Please enter a valid email address first.', 'err');
        return fail('Please enter a valid email address.', 'regEmail');
    }
    sendingCode = true;
    sendCodeBtn.disabled = true;
    sendCodeBtn.textContent = 'Sending…';
    try {
        const res = await signupCodeSendFn({ email });
        const d = (res && res.data) || {};
        if (d.ok) {
            codeSentTo = email;
            setOtpHint(`Code sent to ${d.sentTo || email}. It is valid for ${d.validMin || 10} minutes. Check Spam if you don't see it.`, 'ok');
            showToast('Code sent to your email.', 'success');
            startCooldown(d.resendSec || 60);
            otpInput?.focus();
        } else {
            setOtpHint(d.error || 'Could not send the code. Please try again.', 'err');
            if (d.waitSec) startCooldown(d.waitSec);
            else { sendCodeBtn.disabled = false; sendCodeBtn.textContent = codeSentTo ? 'Resend code' : 'Send code'; }
            if (d.exists) showToast(d.error, 'error');
        }
    } catch (err) {
        console.error('signupCodeSend error:', err);
        setOtpHint('Could not send the code right now. Please check your internet and try again.', 'err');
        sendCodeBtn.disabled = false;
        sendCodeBtn.textContent = codeSentTo ? 'Resend code' : 'Send code';
    } finally {
        sendingCode = false;
    }
});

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
    // v7: e-mail code
    const otpCode = (otpInput?.value || '').trim();
    if (!codeSentTo) {
        setOtpHint('Please press "Send code" and enter the code from your email.', 'err');
        return fail('Please verify your email: press "Send code" first.', 'regOtp');
    }
    if (codeSentTo !== email) {
        resetCodeState();
        return fail('The email was changed. Please press "Send code" again.', 'regOtp');
    }
    if (!/^\d{6}$/.test(otpCode)) return fail('Please enter the 6-digit code from your email.', 'regOtp');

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

        // 1b. v7: server checks the e-mail code and marks the e-mail verified
        const vr = await signupVerifyFn({ code: otpCode });
        const vd = (vr && vr.data) || {};
        if (!vd.ok) {
            const e2 = appError('app/otp', vd.error || 'Wrong email code.');
            e2.needOtp = !!vd.needOtp;
            throw e2;
        }
        // fresh login token that carries "email verified" (needed by the rules)
        await cred.user.getIdToken(true);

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

        try {
            await update(ref(db), updates);
        } catch (wErr) {
            // the database may still use the old token for a moment → once more
            if (!/permission/i.test(String(wErr && (wErr.code || wErr.message)))) throw wErr;
            await cred.user.getIdToken(true);
            await new Promise((r) => setTimeout(r, 1500));
            await update(ref(db), updates);
        }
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
        } else if (/SIGNUP_CODE_NEEDED/.test(String(err.message || ''))) {
            // v7.2: Firebase refused the new login (blocking function) — no fresh e-mail code
            msg = 'Please press "Send code" again and enter the new code from your email.';
            focusId = 'regOtp';
            codeSentTo = '';
            if (otpInput) otpInput.value = '';
            clearInterval(cooldownTimer);
            if (sendCodeBtn) { sendCodeBtn.disabled = false; sendCodeBtn.textContent = 'Send code'; }
            setOtpHint(msg, 'err');
        } else if (/SIGNUP_BLOCKED/.test(String(err.message || ''))) {
            msg = 'Temporary / throw-away email addresses are not allowed. Please use your real email.';
            focusId = 'regEmail';
        } else if (err.code === 'app/otp') {
            msg = err.message;
            focusId = 'regOtp';
            setOtpHint(err.message, 'err');
            if (err.needOtp) {
                codeSentTo = '';
                if (otpInput) otpInput.value = '';
                clearInterval(cooldownTimer);
                if (sendCodeBtn) { sendCodeBtn.disabled = false; sendCodeBtn.textContent = 'Send code'; }
            }
        } else if (err.code === 'functions/unavailable' || err.code === 'functions/internal') {
            msg = 'Could not check the email code right now. Please try again in a minute.';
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

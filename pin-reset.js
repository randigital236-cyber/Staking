// ============================================================
// RND STAKING - PIN-RESET.JS (v1, 22 Dec 2026)
// Opened from the "Forgot PIN" e-mail (sent by Firebase for Ran Digital).
// The link carries a one-time secret code (c=...). The member must be
// logged in to the SAME account; the server (pinForgotFinish) checks the
// code (30 min, once) and saves the new 8-digit PIN. The old PIN stops
// working at once. Nothing about the PIN is stored in the browser.
// ============================================================
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword } from "firebase/auth";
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
const fns = getFunctions(app, 'asia-southeast1');
const $ = (id) => document.getElementById(id);

// The code can arrive directly (?c=...) or inside Firebase's own link
// parameters (continueUrl=... / link=...), so look through every layer.
function findCode() {
    let s = String(window.location.href);
    for (let i = 0; i < 4; i++) {
        const m = /[?&]c=([a-fA-F0-9]{48})(?![a-fA-F0-9])/.exec(s);
        if (m) return m[1].toLowerCase();
        try { const d = decodeURIComponent(s); if (d === s) break; s = d; } catch (_) { break; }
    }
    return '';
}
const CODE = findCode();
try { sessionStorage.setItem('rnd_pin_code', CODE || sessionStorage.getItem('rnd_pin_code') || ''); } catch (_) { /* ignore */ }
const code = () => { if (CODE) return CODE; try { return sessionStorage.getItem('rnd_pin_code') || ''; } catch (_) { return ''; } };
// hide the secret from the address bar / history
try { if (CODE) history.replaceState(null, '', 'pin-reset.html'); } catch (_) { /* ignore */ }

function msg(text, kind) {
    const el = $('prMsg');
    el.textContent = text;
    el.style.display = text ? 'block' : 'none';
    el.style.background = kind === 'ok' ? 'rgba(34,197,94,.12)' : kind === 'info' ? 'rgba(96,165,250,.12)' : 'rgba(248,113,113,.12)';
    el.style.color = kind === 'ok' ? '#4ade80' : kind === 'info' ? '#93c5fd' : '#f87171';
    el.style.border = '1px solid ' + (kind === 'ok' ? 'rgba(34,197,94,.35)' : kind === 'info' ? 'rgba(96,165,250,.35)' : 'rgba(248,113,113,.35)');
}
function step(name) {
    $('prLogin').style.display = name === 'login' ? '' : 'none';
    $('prPin').style.display = name === 'pin' ? '' : 'none';
    const sub = $('prSub');
    if (name === 'login') sub.textContent = 'Please sign in to the same account that asked for this e-mail.';
    if (name === 'pin') sub.textContent = 'Choose your new 8-digit Security PIN.';
    if (name === 'done') sub.textContent = 'Your new Security PIN is active.';
    if (name === 'bad') sub.textContent = 'This link cannot be used.';
}
const busy = (btn, on, label, idle) => { btn.disabled = on; btn.innerHTML = on ? `<span class="btn-text">${label}</span>` : idle; };

['prPin1', 'prPin2'].forEach((id) => $(id).addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 8); }));

if (!code()) {
    step('bad');
    msg('This page must be opened from the "Forgot PIN" e-mail link. Please go to Withdraw / Transfer / Profile and press "Forgot PIN" again.', 'err');
} else {
    onAuthStateChanged(auth, (user) => {
        if ($('prPin').dataset.done) return;
        if (user) { step('pin'); msg('Signed in as ' + (user.email || '') + '.', 'info'); setTimeout(() => $('prPin1').focus(), 50); }
        else step('login');
    });
}

$('prLogin').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('prLoginBtn'), idle = btn.innerHTML;
    const email = String($('prEmail').value || '').trim(), pass = String($('prPassword').value || '');
    if (!email || !pass) { msg('Please enter your e-mail and login password.', 'err'); return; }
    busy(btn, true, 'Signing in…', idle);
    try {
        await signInWithEmailAndPassword(auth, email, pass);
        msg('', '');
    } catch (err) {
        const c = String((err && err.code) || '');
        msg(/too-many/.test(c) ? 'Too many attempts. Please wait a few minutes.'
            : /network/.test(c) ? 'Network problem. Please check your internet.'
            : 'E-mail or password is wrong.', 'err');
    } finally { busy(btn, false, '', idle); }
});

$('prPin').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('prSaveBtn'), idle = btn.innerHTML;
    const a = $('prPin1').value, b = $('prPin2').value;
    if (!/^\d{8}$/.test(a)) { msg('PIN must be exactly 8 digits.', 'err'); return; }
    if (a !== b) { msg('Both PINs do not match.', 'err'); return; }
    busy(btn, true, 'Saving…', idle);
    try {
        const r = ((await httpsCallable(fns, 'pinForgotFinish', { timeout: 60000 })({ code: code(), txPin: a, txPin2: b })) || {}).data || {};
        if (r.ok) {
            $('prPin').dataset.done = '1';
            try { sessionStorage.removeItem('rnd_pin_code'); } catch (_) { /* ignore */ }
            step('done');
            msg('✅ Your new Security PIN is saved. The old PIN does not work any more. Use the new PIN for Withdraw and Transfer.', 'ok');
            return;
        }
        if (r.badLink) { step('bad'); }
        msg(r.error || 'Could not save the PIN. Please try again.', 'err');
    } catch (err) {
        const c = String((err && err.code) || '');
        msg(c.includes('unauthenticated') ? 'Session expired. Please sign in again.' : 'Network problem. Please try again.', 'err');
    } finally { if (!$('prPin').dataset.done) busy(btn, false, '', idle); }
});

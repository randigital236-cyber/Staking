// ============================================================
// RND STAKING - SECURITY PIN (v1.1, 22 Dec 2026)
// v1.1: loginGate() — after every e-mail/password login the member must
//       enter his PIN before using the dashboard (Forgot PIN / Logout shown).
// v1.2 (23 Dec 2026): the dashboard also asks the PIN when the member comes
//       back after being away from the site for more than 3 minutes
//       (saved link, closed tab, other app). Moving between pages inside the
//       site never asks (pin-alive.js keeps the time fresh on every page).
//       Withdraw / Transfer still ask the PIN only when sending.
// v1.4 (30 Dec 2026): the FIRST PIN setup needs the 6-digit e-mail code too.
// v1.3 (30 Dec 2026): askPin({ otp: { purpose, getParams } }) also shows the
//       "E-mail code" box (email-otp.js). onSubmit(pin, code) gets both;
//       the SERVER checks the PIN and the e-mail code.
// ------------------------------------------------------------
// One 8-digit Security PIN for Withdraw and Transfer
// (replaces the old Withdrawal Password and Transfer Password).
// The PIN is checked and saved ONLY by the server (Cloud Functions
// pinSetup / pinChange / pinForgotStart / pinForgotFinish / pinCheck);
// this file only shows the boxes. Nothing about the PIN is stored in
// the browser.
//
// Use on a page:
//   import { createPinKit } from './security-pin.js?v=20261222';
//   const pinKit = createPinKit({ auth, db, fns, toast: showToast });
//   await pinKit.ensureSetup();              // asks to set a PIN if none yet
//   pinKit.askPin({ title, summaryHtml, onSubmit: async (pin) => ({ done:true }) });
//   pinKit.openChange();  pinKit.openForgot();
// ============================================================
import { EmailAuthProvider, reauthenticateWithCredential, signOut } from "firebase/auth";
import { ref, get } from "firebase/database";
import { httpsCallable } from "firebase/functions";
import { mountEmailOtp } from "./email-otp.js?v=20261230";

const PIN_RE = /^\d{8}$/;

const CSS = `
.rpin-ov{position:fixed;inset:0;z-index:3000;background:rgba(3,7,15,.78);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;}
.rpin-box{width:100%;max-width:400px;max-height:calc(100vh - 32px);overflow:auto;background:#0d1424;border:1px solid rgba(46,204,113,.35);border-radius:18px;padding:22px 20px 18px;color:#e6edf6;font-family:Inter,system-ui,sans-serif;box-shadow:0 20px 60px rgba(0,0,0,.55);}
.rpin-head{display:flex;align-items:center;gap:10px;margin-bottom:6px;}
.rpin-head i{font-size:1.5rem;color:#2ecc71;}
.rpin-head h3{font-size:1.12rem;font-weight:700;margin:0;flex:1;color:#fff;}
.rpin-x{background:none;border:0;color:#8b97a8;font-size:1.2rem;cursor:pointer;padding:4px;}
.rpin-text{font-size:.88rem;color:#9fb0c3;line-height:1.5;margin:4px 0 12px;}
.rpin-sum{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:10px 12px;margin-bottom:12px;font-size:.86rem;}
.rpin-label{display:block;font-size:.8rem;font-weight:600;color:#c9d4e2;margin:10px 0 5px;}
.rpin-wrap{position:relative;}
.rpin-in{width:100%;box-sizing:border-box;background:#070c17;border:1px solid rgba(255,255,255,.14);border-radius:12px;color:#fff;padding:12px 44px 12px 14px;font-size:1.25rem;letter-spacing:6px;outline:none;font-family:inherit;}
.rpin-in.pwd{letter-spacing:normal;font-size:1rem;}
.rpin-in:focus{border-color:#2ecc71;box-shadow:0 0 0 3px rgba(46,204,113,.18);}
.rpin-eye{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:0;color:#8b97a8;cursor:pointer;font-size:1.05rem;padding:6px;}
.rpin-err{display:none;color:#f87171;font-size:.84rem;margin-top:10px;line-height:1.4;}
.rpin-ok{display:none;color:#4ade80;font-size:.86rem;margin-top:10px;line-height:1.5;}
.rpin-acts{display:flex;gap:10px;margin-top:16px;}
.rpin-btn{flex:1;border:0;border-radius:12px;padding:12px;font-weight:700;font-size:.95rem;cursor:pointer;font-family:inherit;}
.rpin-btn.main{background:linear-gradient(135deg,#22c55e,#16a34a);color:#04140a;}
.rpin-btn.sec{background:rgba(255,255,255,.07);color:#dbe4ee;border:1px solid rgba(255,255,255,.12);}
.rpin-btn:disabled{opacity:.6;cursor:not-allowed;}
.rpin-links{display:flex;justify-content:space-between;gap:8px;margin-top:12px;font-size:.84rem;}
.rpin-link{background:none;border:0;color:#60a5fa;cursor:pointer;padding:0;font-family:inherit;font-size:inherit;}
.rpin-hint{font-size:.76rem;color:#7d8ca0;margin-top:6px;}
@keyframes rpinspin{to{transform:rotate(360deg)}}
.rpin-spin{display:inline-block;width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:rpinspin .7s linear infinite;vertical-align:-2px;margin-right:6px;}
`;

function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function createPinKit({ auth, db, fns, toast }) {
    const say = (m, t) => { try { (toast || ((x) => alert(x)))(m, t); } catch (_) { /* ignore */ } };
    const call = (name, data) => httpsCallable(fns, name, { timeout: 60000 })(data || {}).then((r) => (r && r.data) || {});
    let pinSetCache = null;
    let open = null;     // current overlay

    if (!document.getElementById('rpinCss')) {
        const st = document.createElement('style'); st.id = 'rpinCss'; st.textContent = CSS; document.head.appendChild(st);
    }

    async function hasPin(force) {
        const u = auth.currentUser;
        if (!u) return false;
        if (pinSetCache !== null && !force) return pinSetCache;
        try { pinSetCache = (await get(ref(db, `users/${u.uid}/pinSet`))).val() === true; }
        catch (e) { console.warn('pinSet read', e); pinSetCache = false; }
        return pinSetCache;
    }

    // ---------- one overlay builder ----------
    function overlay({ icon, title, text, summaryHtml, fields, button, closable = true, links = [], foot = '' }) {
        if (open) open.close(true);
        const ov = document.createElement('div');
        ov.className = 'rpin-ov';
        ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
        ov.innerHTML = `<div class="rpin-box">
            <div class="rpin-head"><i class="bi ${icon || 'bi-shield-lock-fill'}"></i><h3>${esc(title)}</h3>${closable ? '<button type="button" class="rpin-x" data-x aria-label="Close"><i class="bi bi-x-lg"></i></button>' : ''}</div>
            ${text ? `<p class="rpin-text">${text}</p>` : ''}
            ${summaryHtml ? `<div class="rpin-sum">${summaryHtml}</div>` : ''}
            ${fields.map((f) => `<div data-wrap="${f.id}" style="${f.hidden ? 'display:none' : ''}">
                <label class="rpin-label" for="rpin_${f.id}">${esc(f.label)}</label>
                <div class="rpin-wrap"><input id="rpin_${f.id}" class="rpin-in ${f.pwd ? 'pwd' : ''}" type="password" ${f.pwd ? 'autocomplete="current-password"' : 'inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off"'} placeholder="${esc(f.ph || '')}">
                <button type="button" class="rpin-eye" data-eye="${f.id}" aria-label="Show"><i class="bi bi-eye"></i></button></div>
                ${f.hint ? `<div class="rpin-hint">${esc(f.hint)}</div>` : ''}</div>`).join('')}
            <div class="rpin-err" role="alert"></div><div class="rpin-ok" role="status"></div>
            <div class="rpin-acts">${closable ? '<button type="button" class="rpin-btn sec" data-x>Cancel</button>' : ''}<button type="button" class="rpin-btn main" data-go>${button}</button></div>
            ${links.length ? `<div class="rpin-links">${links.map((l, i) => `<button type="button" class="rpin-link" data-link="${i}">${l.html}</button>`).join('')}</div>` : ''}
            ${foot}
        </div>`;
        document.body.appendChild(ov);
        const q = (s) => ov.querySelector(s);
        const inp = (id) => q('#rpin_' + id);
        fields.forEach((f) => {
            const el = inp(f.id);
            if (!f.pwd) el.addEventListener('input', () => { const v = el.value.replace(/\D/g, '').slice(0, 8); if (v !== el.value) el.value = v; });
            el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); q('[data-go]').click(); } });
        });
        ov.querySelectorAll('[data-eye]').forEach((b) => b.addEventListener('click', () => {
            const el = inp(b.dataset.eye); const show = el.type === 'password';
            el.type = show ? 'text' : 'password'; b.innerHTML = `<i class="bi ${show ? 'bi-eye-slash' : 'bi-eye'}"></i>`;
        }));
        let onClose = null;
        const api = {
            el: ov, inp, q,
            val: (id) => String(inp(id).value || ''),
            show: (id, on) => { const w = q(`[data-wrap="${id}"]`); if (w) w.style.display = on ? '' : 'none'; },
            visible: (id) => { const w = q(`[data-wrap="${id}"]`); return !!w && w.style.display !== 'none'; },
            err: (m) => { const e = q('.rpin-err'); e.textContent = m || ''; e.style.display = m ? 'block' : 'none'; if (m) q('.rpin-ok').style.display = 'none'; },
            ok: (h) => { const e = q('.rpin-ok'); e.innerHTML = h || ''; e.style.display = h ? 'block' : 'none'; if (h) q('.rpin-err').style.display = 'none'; },
            busy: (on, label) => { const b = q('[data-go]'); b.disabled = on; b.innerHTML = on ? `<span class="rpin-spin"></span>${label || 'Please wait…'}` : button; },
            onGo: (fn) => q('[data-go]').addEventListener('click', fn),
            onClose: (fn) => { onClose = fn; },
            close: (silent) => { if (!ov.isConnected) return; ov.remove(); if (open === api) open = null; if (!silent && onClose) onClose(); }
        };
        ov.querySelectorAll('[data-x]').forEach((b) => b.addEventListener('click', () => api.close()));
        links.forEach((l, i) => q(`[data-link="${i}"]`).addEventListener('click', () => l.fn(api)));
        open = api;
        setTimeout(() => { const first = fields.find((f) => !f.hidden); if (first) inp(first.id).focus(); }, 60);
        return api;
    }

    async function reauth(password) {
        const u = auth.currentUser;
        if (!u || !u.email) throw new Error('Session expired. Please log in again.');
        try {
            await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, password));
            await u.getIdToken(true);
        } catch (e) {
            const c = String((e && e.code) || '');
            if (/wrong-password|invalid-credential|invalid-login/.test(c)) throw new Error('Incorrect account (login) password.');
            if (/too-many-requests/.test(c)) throw new Error('Too many attempts. Please wait a few minutes.');
            throw new Error('Could not confirm your password. Please try again.');
        }
    }
    const netErr = (e) => {
        const c = String((e && e.code) || '');
        if (c.includes('unauthenticated')) return 'Session expired. Please log in again.';
        if (c.includes('permission-denied')) return 'Your account is blocked. Please contact support.';
        return 'Network problem. Please check your internet and try again.';
    };

    // ---------- SET PIN (first time) ----------
    function ensureSetup({ mandatory = true, reason } = {}) {
        return new Promise(async (resolve) => {
            if (await hasPin()) { resolve(true); return; }
            const o = overlay({
                icon: 'bi-shield-lock-fill',
                title: 'Set Your Security PIN',
                text: `${reason ? esc(reason) + '<br>' : ''}Create an <b style="color:#4ade80">8-digit PIN</b> and confirm it with the <b style="color:#93c5fd">code we e-mail you</b>. The PIN opens your dashboard; Withdraw and Transfer need the PIN + an e-mail code. Do not share it with anyone — Ran Digital never asks for your PIN.`,
                fields: [
                    { id: 'p1', label: 'New PIN (8 digits)', ph: '••••••••', hint: 'Avoid easy PINs like 12345678 or 11111111.' },
                    { id: 'p2', label: 'Re-confirm PIN', ph: '••••••••' },
                    { id: 'acct', label: 'Account (login) password', pwd: true, hidden: true, ph: 'Your login password' }
                ],
                button: '<i class="bi bi-check-circle"></i> Save PIN',
                closable: !mandatory,
                links: mandatory ? [{ html: '<i class="bi bi-box-arrow-right"></i> Logout', fn: async () => { try { await signOut(auth); } catch (_) { /* ignore */ } location.replace('login.html'); } }] : []
            });
            const holder = document.createElement('div');
            o.q('.rpin-err').before(holder);
            const otpBox = mountEmailOtp(holder, { fns, purpose: 'pinsetup', getParams: () => ({}) });
            o.onClose(() => { otpBox.destroy(); resolve(false); });
            o.onGo(async () => {
                const a = o.val('p1'), b = o.val('p2');
                if (!PIN_RE.test(a)) return o.err('PIN must be exactly 8 digits.');
                if (a !== b) return o.err('Both PINs do not match.');
                const code = otpBox.value();
                if (!/^\d{6}$/.test(code)) return o.err('Press "Send code" and enter the 6-digit code from your e-mail.');
                o.err(''); o.busy(true, 'Saving…');
                try {
                    if (o.visible('acct')) {
                        if (!o.val('acct')) { o.busy(false); return o.err('Please enter your account (login) password.'); }
                        await reauth(o.val('acct'));
                    }
                    const r = await call('pinSetup', { txPin: a, txPin2: b, otp: code });
                    if (r.needOtp || r.wrongOtp) { if (r.needOtp) otpBox.clear(); otpBox.focus(); o.busy(false); return o.err(r.error); }
                    if (r.ok || r.exists) {
                        pinSetCache = true; otpBox.destroy(); o.close(true); markOk();
                        say(r.ok ? '✅ Security PIN saved! Keep it secret.' : 'Your PIN is already set.', 'success');
                        resolve(true); return;
                    }
                    if (r.needReauth) { o.show('acct', true); o.inp('acct').focus(); o.busy(false); return o.err('For your safety, please also enter your account (login) password.'); }
                    o.busy(false); o.err(r.error || 'Could not save the PIN.');
                } catch (e) { o.busy(false); o.err(e && e.message && !e.code ? e.message : netErr(e)); }
            });
        });
    }

    // ---------- ASK PIN (before withdraw / transfer) ----------
    // onSubmit(pin) → { done:true } | { retry:true, error, needReauth, noPin }
    function askPin({ title, summaryHtml, needAccount = false, button, onSubmit, onCancel, mandatory = false, text, otp = null }) {
        return new Promise(async (resolve) => {
            if (!(await hasPin())) {
                const ok = await ensureSetup({ mandatory: false, reason: 'You need a Security PIN first.' });
                if (!ok) { if (onCancel) onCancel(); resolve('cancel'); return; }
            }
            let finished = false;
            const o = overlay({
                icon: 'bi-shield-lock-fill',
                title: title || 'Enter Security PIN',
                text: text || 'Enter your <b style="color:#4ade80">8-digit Security PIN</b> to confirm.',
                summaryHtml,
                fields: [
                    { id: 'acct', label: 'Account (login) password', pwd: true, hidden: !needAccount, ph: 'Your login password' },
                    { id: 'pin', label: 'Security PIN', ph: '••••••••' }
                ],
                button: button || '<i class="bi bi-shield-check"></i> Confirm',
                closable: !mandatory,
                links: mandatory
                    ? [{ html: '<i class="bi bi-question-circle"></i> Forgot PIN?', fn: (api) => { finished = true; api.close(true); if (onCancel) onCancel(); resolve('forgot'); } },
                       { html: '<i class="bi bi-box-arrow-right"></i> Logout', fn: () => logoutNow() }]
                    : [{ html: '<i class="bi bi-question-circle"></i> Forgot PIN?', fn: (api) => { finished = true; api.close(true); if (onCancel) onCancel(); resolve('cancel'); openForgot(); } }]
            });
            let otpBox = null;
            if (otp) {
                const holder = document.createElement('div');
                o.q('.rpin-err').before(holder);
                otpBox = mountEmailOtp(holder, { fns, purpose: otp.purpose, getParams: otp.getParams });
            }
            o.onClose(() => { if (otpBox) otpBox.destroy(); if (!finished) { finished = true; if (onCancel) onCancel(); resolve('cancel'); } });
            o.onGo(async () => {
                const pin = o.val('pin');
                if (!PIN_RE.test(pin)) return o.err('Please enter your 8-digit PIN.');
                const code = otpBox ? otpBox.value() : '';
                if (otpBox && !/^\d{6}$/.test(code)) return o.err('Press "Send code" and enter the 6-digit code from your e-mail.');
                o.err(''); o.busy(true, 'Processing…');
                try {
                    if (o.visible('acct')) {
                        if (!o.val('acct')) { o.busy(false); return o.err('Please enter your account (login) password.'); }
                        await reauth(o.val('acct'));
                        o.show('acct', false);
                    }
                    const res = (await onSubmit(pin, code)) || { done: true };
                    if (res.noPin) { pinSetCache = false; finished = true; o.close(true); await ensureSetup({ mandatory: false, reason: 'Please set your Security PIN, then press again.' }); if (onCancel) onCancel(); resolve('cancel'); return; }
                    if (res.retry) {
                        o.busy(false);
                        if (res.needReauth) { o.show('acct', true); setTimeout(() => o.inp('acct').focus(), 30); }
                        else if (res.otp && otpBox) { if (res.clearOtp) otpBox.clear(); otpBox.focus(); }
                        else { o.inp('pin').value = ''; o.inp('pin').focus(); }
                        return o.err(res.error || 'Please try again.');
                    }
                    finished = true; if (otpBox) otpBox.destroy(); o.close(true); resolve('done');
                } catch (e) { o.busy(false); o.err(e && e.message ? e.message : 'Something went wrong. Please try again.'); }
            });
        });
    }

    async function logoutNow() {
        try { localStorage.removeItem('rnd_pin_ok'); } catch (_) { /* ignore */ }
        try { await signOut(auth); } catch (_) { /* ignore */ }
        location.replace('login.html');
    }
    const AWAY_MS = 3 * 60 * 1000;   // v1.2: away from the site longer than this → dashboard asks the PIN
    const markOk = () => { try { const u = auth.currentUser; if (u) { localStorage.setItem('rnd_pin_ok', u.uid); localStorage.setItem('rnd_pin_seen', String(Date.now())); localStorage.removeItem('rnd_pin_need'); } } catch (_) { /* ignore */ } };
    const needPin = (uid) => {
        try {
            if (localStorage.getItem('rnd_pin_need') === '1') return true;
            if (localStorage.getItem('rnd_pin_ok') !== uid) return true;
            const seen = Number(localStorage.getItem('rnd_pin_seen') || 0);
            return !(seen > 0 && Date.now() - seen <= AWAY_MS);
        } catch (_) { return true; }
    };
    const touch = () => { try { if (localStorage.getItem('rnd_pin_ok')) localStorage.setItem('rnd_pin_seen', String(Date.now())); } catch (_) { /* ignore */ } };

    // ---------- PIN AFTER LOGIN (v1.1) ----------
    // login.js marks every e-mail/password login (rnd_pin_need). The dashboard
    // then asks the PIN once for that login. No PIN yet → set one first.
    // (This is a website check; the money itself is protected by the SERVER,
    //  which checks the PIN again on every Withdraw and Transfer.)
    let gateOpen = false, watching = false;
    async function loginGate() {
        if (gateOpen) return false;
        const u = auth.currentUser;
        if (!u) return true;
        // v1.2: while this page is open and visible the time stays fresh;
        // coming back to this tab after > 3 minutes away asks again
        if (!watching) {
            watching = true;
            setInterval(() => { if (!gateOpen && document.visibilityState === 'visible' && !needPin(u.uid)) touch(); }, 20000);
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible') { if (!gateOpen && !needPin(u.uid)) touch(); return; }
                if (needPin(u.uid)) loginGate(); else touch();
            });
            window.addEventListener('pagehide', () => { if (!gateOpen && !needPin(u.uid)) touch(); });
        }
        if (!(await hasPin(true))) { gateOpen = true; const ok = await ensureSetup({ mandatory: true }); gateOpen = false; if (ok) markOk(); return ok; }
        if (!needPin(u.uid)) { touch(); return true; }
        gateOpen = true;
        try { return await askGate(); } finally { gateOpen = false; }
    }
    async function askGate() {
        for (;;) {
            let unlocked = false;
            const r = await askPin({
                title: 'Enter Security PIN', mandatory: true,
                text: 'For your safety, enter your <b style="color:#4ade80">8-digit Security PIN</b> to open your account.',
                button: '<i class="bi bi-unlock"></i> Unlock',
                onSubmit: async (pin) => {
                    try {
                        const res = await call('pinCheck', { txPin: pin });
                        if (res.ok) { unlocked = true; markOk(); return { done: true }; }
                        if (res.noPin) return { noPin: true };
                        return { retry: true, error: res.error };
                    } catch (e) { return { retry: true, error: netErr(e) }; }
                }
            });
            if (unlocked || r === 'done') return true;
            if (r === 'forgot') { await new Promise((res) => { const f = openForgot(); f.onClose(res); }); continue; }
            if (!(await hasPin(true))) { const ok = await ensureSetup({ mandatory: true }); if (ok) markOk(); return ok; }
        }
    }

    // ---------- CHANGE PIN ----------
    function openChange() {
        return new Promise(async (resolve) => {
            if (!(await hasPin(true))) { resolve(await ensureSetup({ mandatory: false })); return; }
            const o = overlay({
                icon: 'bi-key-fill', title: 'Change Security PIN',
                text: 'Enter your current PIN and choose a new 8-digit PIN.',
                fields: [
                    { id: 'old', label: 'Current PIN', ph: '••••••••' },
                    { id: 'p1', label: 'New PIN (8 digits)', ph: '••••••••' },
                    { id: 'p2', label: 'Re-confirm new PIN', ph: '••••••••' }
                ],
                button: '<i class="bi bi-check-circle"></i> Change PIN',
                links: [{ html: '<i class="bi bi-question-circle"></i> Forgot current PIN?', fn: (api) => { api.close(true); resolve(false); openForgot(); } }]
            });
            o.onClose(() => resolve(false));
            o.onGo(async () => {
                const old = o.val('old'), a = o.val('p1'), b = o.val('p2');
                if (!PIN_RE.test(old)) return o.err('Please enter your current 8-digit PIN.');
                if (!PIN_RE.test(a)) return o.err('New PIN must be exactly 8 digits.');
                if (a !== b) return o.err('Both new PINs do not match.');
                o.busy(true, 'Saving…');
                try {
                    const r = await call('pinChange', { oldPin: old, txPin: a, txPin2: b });
                    if (r.ok) { o.close(true); say('✅ Security PIN changed successfully.', 'success'); resolve(true); return; }
                    o.busy(false); o.err(r.error || 'Could not change the PIN.');
                } catch (e) { o.busy(false); o.err(netErr(e)); }
            });
        });
    }

    // ---------- FORGOT PIN (secure e-mail link) ----------
    function openForgot() {
        const u = auth.currentUser;
        const o = overlay({
            icon: 'bi-envelope-check-fill', title: 'Forgot Security PIN',
            text: `We will send a <b>secure link</b> from <b>Ran Digital</b> to your registered e-mail${u && u.email ? ` (<b>${esc(u.email.replace(/^(.{2}).*(@.*)$/, '$1****$2'))}</b>)` : ''}. Open it on this device and set a new PIN. The link works once and only for 30 minutes. Your old PIN stops working when the new one is saved.`,
            fields: [],
            button: '<i class="bi bi-send"></i> Send Secure Link'
        });
        let sent = false;
        o.onGo(async () => {
            if (sent) { o.close(); return; }
            o.busy(true, 'Sending…');
            try {
                const r = await call('pinForgotStart', {});
                if (r.ok) {
                    sent = true;
                    o.ok(`✅ E-mail sent to <b>${esc(r.email || 'your e-mail')}</b>.<br>Open it and click the link (also check the <b>Spam / Promotions</b> folder). The subject says <i>“Sign in to Ran Digital”</i>.`);
                    const b = o.q('[data-go]'); b.disabled = false; b.innerHTML = 'OK';
                    const c = o.q('.rpin-btn.sec'); if (c) c.style.display = 'none';
                    return;
                }
                o.busy(false); o.err(r.error || 'Could not send the e-mail.');
            } catch (e) { o.busy(false); o.err(netErr(e)); }
        });
        return o;
    }

    // ---------- only check the PIN (e.g. change saved address) ----------
    function checkPin({ title, summaryHtml } = {}) {
        return new Promise((resolve) => {
            askPin({
                title: title || 'Confirm with PIN', summaryHtml,
                onSubmit: async (pin) => {
                    try {
                        const r = await call('pinCheck', { txPin: pin });
                        if (r.ok) { resolve(true); return { done: true }; }
                        if (r.noPin) return { noPin: true };
                        return { retry: true, error: r.error };
                    } catch (e) { return { retry: true, error: netErr(e) }; }
                },
                onCancel: () => resolve(false)
            });
        });
    }

    return { hasPin, ensureSetup, askPin, openChange, openForgot, checkPin, loginGate, resetCache: () => { pinSetCache = null; } };
}

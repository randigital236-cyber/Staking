// ============================================================
// RND STAKING - E-MAIL CODE BOX (v1, 30 Dec 2026)
// Used by Withdraw, Transfer and the FIRST PIN setup: "Send code" → the SERVER (function otpSend)
// e-mails a 6-digit code to the member's login e-mail. The code works only
// for this exact wallet + amount + address/recipient, for 10 minutes, once.
// The page never sees or stores the code — the member types it in.
//
//   import { mountEmailOtp } from './email-otp.js?v=20261230';
//   const box = mountEmailOtp(containerEl, { fns, purpose: 'withdraw',
//                getParams: () => ({ walletType, amount, target }) });
//   box.value()  → '123456' or ''      box.clear()
// ============================================================
import { httpsCallable } from "firebase/functions";

const CSS = `
.eotp{margin-top:12px}
.eotp-label{display:block;font-size:.8rem;font-weight:600;color:#c9d4e2;margin:0 0 5px}
.eotp-row{display:flex;gap:8px}
.eotp-in{flex:1;min-width:0;box-sizing:border-box;background:#070c17;border:1px solid rgba(255,255,255,.14);border-radius:12px;color:#fff;padding:12px 14px;font-size:1.25rem;letter-spacing:6px;outline:none;font-family:inherit}
.eotp-in:focus{border-color:#60a5fa;box-shadow:0 0 0 3px rgba(96,165,250,.18)}
.eotp-btn{flex-shrink:0;border:1px solid rgba(96,165,250,.45);background:rgba(96,165,250,.12);color:#bfdbfe;border-radius:12px;padding:0 14px;font-weight:700;font-size:.86rem;cursor:pointer;font-family:inherit;white-space:nowrap}
.eotp-btn:disabled{opacity:.6;cursor:not-allowed}
.eotp-msg{font-size:.78rem;margin-top:6px;line-height:1.45;color:#7d8ca0}
.eotp-msg.ok{color:#4ade80}.eotp-msg.err{color:#f87171}
`;
let cssDone = false;
function addCss() {
    if (cssDone) return;
    cssDone = true;
    const s = document.createElement('style');
    s.textContent = CSS;
    document.head.appendChild(s);
}

export function mountEmailOtp(container, { fns, purpose, getParams }) {
    addCss();
    const id = 'eotp_' + Math.random().toString(36).slice(2, 8);
    container.innerHTML = `<div class="eotp">
        <label class="eotp-label" for="${id}">E-mail code (6 digits)</label>
        <div class="eotp-row">
          <input id="${id}" class="eotp-in" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="••••••">
          <button type="button" class="eotp-btn"><i class="bi bi-envelope"></i> Send code</button>
        </div>
        <div class="eotp-msg">${purpose === 'pinsetup' ? 'Press <b>Send code</b> — we e-mail you a code to confirm your e-mail.' : 'Press <b>Send code</b> — we e-mail you a code for this exact amount and address.'}</div>
      </div>`;
    const inp = container.querySelector('input');
    const btn = container.querySelector('button');
    const msg = container.querySelector('.eotp-msg');
    let timer = null;
    const say = (t, cls) => { msg.className = 'eotp-msg' + (cls ? ' ' + cls : ''); msg.innerHTML = t; };
    const cooldown = (sec) => {
        if (timer) clearInterval(timer);
        let left = Math.max(1, Math.round(sec));
        btn.disabled = true;
        btn.textContent = `Resend ${left}s`;
        timer = setInterval(() => {
            left -= 1;
            if (left <= 0) { clearInterval(timer); timer = null; btn.disabled = false; btn.innerHTML = '<i class="bi bi-arrow-repeat"></i> Resend'; }
            else btn.textContent = `Resend ${left}s`;
        }, 1000);
    };
    inp.addEventListener('input', () => { const v = inp.value.replace(/\D/g, '').slice(0, 6); if (v !== inp.value) inp.value = v; });
    btn.addEventListener('click', async () => {
        const p = (getParams && getParams()) || {};
        if (purpose !== 'pinsetup' && (!(Number(p.amount) > 0) || !p.walletType || !p.target)) { say('Fill in the wallet, amount and address/recipient first.', 'err'); return; }
        btn.disabled = true;
        btn.innerHTML = 'Sending…';
        try {
            const r = (await httpsCallable(fns, 'otpSend', { timeout: 40000 })(purpose === 'pinsetup' ? { purpose } : { purpose, walletType: p.walletType, amount: Number(p.amount), target: p.target })).data || {};
            if (r.ok) {
                say(`✅ Code sent to <b>${String(r.sentTo || 'your e-mail').replace(/[<>&]/g, '')}</b>. Valid ${Number(r.validMin) || 10} minutes. Check Spam too.`, 'ok');
                cooldown(Number(r.resendSec) || 60);
                inp.value = '';
                inp.focus();
            } else {
                say(r.error || 'Could not send the code.', 'err');
                if (r.waitSec) cooldown(r.waitSec);
                else { btn.disabled = false; btn.innerHTML = '<i class="bi bi-envelope"></i> Send code'; }
            }
        } catch (e) {
            console.error('otpSend failed', e);
            say('Network problem. Please try again.', 'err');
            btn.disabled = false;
            btn.innerHTML = '<i class="bi bi-envelope"></i> Send code';
        }
    });
    return {
        value: () => String(inp.value || '').trim(),
        clear: () => { inp.value = ''; },
        focus: () => inp.focus(),
        error: (t) => say(t, 'err'),
        destroy: () => { if (timer) clearInterval(timer); container.innerHTML = ''; }
    };
}

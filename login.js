/* =========================================================
   RND Staking - Login Logic (v2.1, 31 Dec 2026: asks for the Google
   Authenticator code on accounts that have 2-step login switched on)
   Firebase Auth + Realtime Database

   What changed vs. the old version:
   - Firebase cost: the old code downloaded the user's WHOLE record
     (packages, transactions, history...) just to read "banned".
     Now it reads only two tiny fields. A full read happens only
     in the rare case where both fields are missing (very old accounts).
   - The listener is handled once (no double redirect / double reads).
   - The Sign In button stays disabled after a successful login until
     the redirect happens (no double submit).
   - Password reset uses an in-page panel instead of a browser prompt,
     and does not reveal whether an email is registered.
   - Same Firebase project, same config, same paths. Nothing is written.
   ========================================================= */

import { initializeApp } from "firebase/app";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  getMultiFactorResolver,
  TotpMultiFactorGenerator
} from "firebase/auth";
import { getDatabase, ref, get } from "firebase/database";

/* ---------- Firebase Config (unchanged) ---------- */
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

const app  = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db   = getDatabase(app);

/* ---------- Constants ---------- */
const DASHBOARD_URL = 'dashboard.html';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BTN_IDLE_HTML = '<span class="btn-text">Sign In <i class="bi bi-arrow-right"></i></span>';
const BTN_BUSY_HTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Signing in...';
const BTN_OK_HTML   = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Opening dashboard...';

/* ---------- DOM Elements ---------- */
const $ = (id) => document.getElementById(id);
const loginForm          = $('loginForm');
const loginEmail         = $('loginEmail');
const loginPassword      = $('loginPassword');
const loginBtn           = $('loginBtn');
const togglePassword     = $('togglePassword');
const forgotPasswordLink = $('forgotPasswordLink');
const toastContainer     = $('toastContainer');
const resetPanel         = $('resetPanel');
const resetEmail         = $('resetEmail');
const resetSendBtn       = $('resetSendBtn');
const resetCancelBtn     = $('resetCancelBtn');

/* ---------- State ---------- */
let isSubmitting   = false;   // login form in progress
let isCheckingUser = false;   // auth-state check in progress
let isRedirecting  = false;   // redirect already started
let isResetting    = false;   // reset email in progress

/* =========================================================
   Toast Helper (text is always inserted as plain text = XSS safe)
   ========================================================= */
function showToast(message, type = 'success') {
  if (!toastContainer) return;
  const icons = {
    success: 'bi-check-circle-fill text-success',
    error:   'bi-exclamation-triangle-fill text-danger',
    info:    'bi-info-circle-fill text-info'
  };
  const toast = document.createElement('div');
  toast.className = `toast-custom ${icons[type] ? type : 'info'}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.innerHTML = `<i class="bi ${icons[type] || icons.info}" aria-hidden="true"></i><span class="toast-msg"></span>`;
  toast.querySelector('.toast-msg').textContent = String(message);

  // Keep at most 3 toasts on screen
  while (toastContainer.children.length >= 3) toastContainer.firstElementChild.remove();
  toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(30px)';
    setTimeout(() => toast.remove(), 300);
  }, 5000);
}

/* =========================================================
   Button state helpers
   ========================================================= */
function setLoginBusy(state) {
  if (!loginBtn) return;
  if (state === 'busy') {
    loginBtn.disabled = true;
    loginBtn.innerHTML = BTN_BUSY_HTML;
  } else if (state === 'ok') {
    loginBtn.disabled = true;
    loginBtn.innerHTML = BTN_OK_HTML;
  } else {
    loginBtn.disabled = false;
    loginBtn.innerHTML = BTN_IDLE_HTML;
  }
}

function setFormEnabled(enabled) {
  [loginEmail, loginPassword].forEach((el) => { if (el) el.disabled = !enabled; });
}

/* =========================================================
   Password Visibility Toggle
   ========================================================= */
if (togglePassword && loginPassword) {
  togglePassword.addEventListener('click', () => {
    const show = loginPassword.type === 'password';
    loginPassword.type = show ? 'text' : 'password';
    togglePassword.innerHTML = show ? '<i class="bi bi-eye-slash"></i>' : '<i class="bi bi-eye"></i>';
    togglePassword.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });
}

/* =========================================================
   Small, cheap account check
   Returns: { status: 'ok' | 'banned' | 'missing' }
   Throws on network / permission errors.
   ========================================================= */
async function checkAccount(uid) {
  const base = 'users/' + uid;

  // 1) Two tiny reads instead of downloading the whole user record
  const [bannedSnap, codeSnap] = await Promise.all([
    get(ref(db, base + '/banned')),
    get(ref(db, base + '/referralCode'))
  ]);

  const bannedVal = bannedSnap.exists() ? bannedSnap.val() : null;
  if (bannedVal === true || bannedVal === 'true') return { status: 'banned' };
  if (bannedSnap.exists() || codeSnap.exists()) return { status: 'ok' };

  // 2) Rare fallback: very old accounts may have neither field.
  //    Check a few other small fields before concluding the record is missing.
  const [emailSnap, uidSnap, nameSnap] = await Promise.all([
    get(ref(db, base + '/email')),
    get(ref(db, base + '/uid')),
    get(ref(db, base + '/username'))
  ]);
  if (emailSnap.exists() || uidSnap.exists() || nameSnap.exists()) return { status: 'ok' };

  // 3) Last resort (only for unusual records): one full read, same as the old behaviour.
  const fullSnap = await get(ref(db, base));
  if (!fullSnap.exists()) return { status: 'missing' };
  const data = fullSnap.val() || {};
  if (data.banned === true || data.banned === 'true') return { status: 'banned' };
  return { status: 'ok' };
}

function goToDashboard() {
  if (isRedirecting) return;
  isRedirecting = true;
  setLoginBusy('ok');
  setFormEnabled(false);
  // replace() so the Back button does not return to the login page
  window.location.replace(DASHBOARD_URL);
}

/* =========================================================
   Auth State Listener
   (redirects already-logged-in users, blocks banned users)
   ========================================================= */
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    // Logged out: make sure the form is usable
    if (!isSubmitting && !isRedirecting) {
      setLoginBusy('idle');
      setFormEnabled(true);
    }
    return;
  }
  if (isCheckingUser || isRedirecting) return;
  isCheckingUser = true;

  try {
    const { status } = await checkAccount(user.uid);

    if (status === 'banned') {
      await signOut(auth);
      showToast('Your account has been banned. Please contact support.', 'error');
      resetFormAfterFailure();
      return;
    }

    if (status === 'missing') {
      // Auth user exists but no DB record → sign out to avoid an orphan session (old behaviour kept)
      console.warn('No database record found for authenticated user.');
      await signOut(auth);
      showToast('Account data not found. Please contact support.', 'error');
      resetFormAfterFailure();
      return;
    }

    goToDashboard();
  } catch (err) {
    console.error('Error checking user record:', err);
    // Do NOT sign out on a network error - the user is probably valid
    showToast('Network error while opening your account. Please check your connection and refresh.', 'error');
    resetFormAfterFailure();
  } finally {
    isCheckingUser = false;
  }
});

function resetFormAfterFailure() {
  isSubmitting = false;
  setLoginBusy('idle');
  setFormEnabled(true);
}

/* =========================================================
   Login Form Submit
   ========================================================= */
function loginErrorMessage(code, fallback) {
  switch (code) {
    case 'app/mfa-cancelled':
      return 'Login cancelled. The Google Authenticator code is needed for this account.';
    case 'auth/invalid-verification-code':
      return 'Wrong Google Authenticator code. Please try again.';
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
      return 'Invalid email or password. Please try again.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/too-many-requests':
      return 'Too many failed attempts. Please wait a few minutes and try again.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your connection.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Please contact support.';
    default:
      return fallback || 'Login failed. Please try again.';
  }
}

if (loginForm) {
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmitting || isRedirecting) return;   // block double submit

    const email = (loginEmail?.value || '').trim();
    const pass  = loginPassword?.value || '';

    if (!email || !pass) {
      showToast('Please enter both email and password.', 'error');
      (email ? loginPassword : loginEmail)?.focus();
      return;
    }
    if (!EMAIL_RE.test(email)) {
      showToast('Please enter a valid email address.', 'error');
      loginEmail?.focus();
      return;
    }

    isSubmitting = true;
    setLoginBusy('busy');

    try {
      // v-PIN: every e-mail/password login must enter the Security PIN on the dashboard
      try { localStorage.setItem('rnd_pin_need', '1'); } catch (_) { /* ignore */ }
      try {
        await signInWithEmailAndPassword(auth, email, pass);
      } catch (mfaErr) {
        // v2.1: accounts with Google Authenticator (2-step) — ask for the 6-digit code
        if (mfaErr?.code !== 'auth/multi-factor-auth-required') throw mfaErr;
        const resolver = getMultiFactorResolver(auth, mfaErr);
        const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
        if (!hint) throw mfaErr;
        for (let tries = 0; ; tries++) {
          const code = (prompt('Google Authenticator\n\nType the 6-digit code for "RND Admin":') || '').trim();
          if (!code) throw Object.assign(new Error('cancelled'), { code: 'app/mfa-cancelled' });
          try {
            await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code));
            break;
          } catch (codeErr) {
            if (codeErr?.code === 'auth/invalid-verification-code' && tries < 2) { alert('Wrong code. Please type the newest code from the app.'); continue; }
            throw codeErr;
          }
        }
      }
      // Success: onAuthStateChanged checks the account and redirects.
      // Keep the button disabled - no "finally" re-enable here.
    } catch (err) {
      console.error('Login error:', err?.code, err?.message);
      showToast(loginErrorMessage(err?.code), 'error');
      resetFormAfterFailure();
      if (loginPassword) { loginPassword.value = ''; loginPassword.focus(); }
    }
  });
}

/* =========================================================
   Forgot Password (in-page panel)
   ========================================================= */
function openResetPanel() {
  if (!resetPanel) return false;
  resetPanel.classList.add('open');
  if (resetEmail) {
    resetEmail.value = (loginEmail?.value || '').trim();
    resetEmail.focus();
  }
  return true;
}

function closeResetPanel() {
  if (!resetPanel) return;
  resetPanel.classList.remove('open');
  forgotPasswordLink?.focus();
}

async function sendReset(emailRaw) {
  if (isResetting) return;
  const email = String(emailRaw || '').trim();
  if (!EMAIL_RE.test(email)) {
    showToast('Please enter a valid email address.', 'error');
    resetEmail?.focus();
    return;
  }

  isResetting = true;
  if (resetSendBtn) {
    resetSendBtn.disabled = true;
    resetSendBtn.innerHTML = '<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Sending...';
  }

  try {
    await sendPasswordResetEmail(auth, email);
    // Same message whether or not the email exists (privacy)
    showToast('If an account exists for this email, a reset link has been sent. Please check your inbox and spam folder.', 'success');
    closeResetPanel();
  } catch (err) {
    console.error('Reset error:', err?.code, err?.message);
    if (err?.code === 'auth/user-not-found') {
      showToast('If an account exists for this email, a reset link has been sent. Please check your inbox and spam folder.', 'success');
      closeResetPanel();
    } else if (err?.code === 'auth/invalid-email') {
      showToast('Please enter a valid email address.', 'error');
    } else if (err?.code === 'auth/too-many-requests') {
      showToast('Too many requests. Please try again later.', 'error');
    } else if (err?.code === 'auth/network-request-failed') {
      showToast('Network error. Please check your connection.', 'error');
    } else {
      showToast('Failed to send reset email. Please try again.', 'error');
    }
  } finally {
    isResetting = false;
    if (resetSendBtn) {
      resetSendBtn.disabled = false;
      resetSendBtn.innerHTML = '<span class="btn-text">Send link</span>';
    }
  }
}

if (forgotPasswordLink) {
  forgotPasswordLink.addEventListener('click', (e) => {
    e.preventDefault();
    if (openResetPanel()) return;
    // Fallback if the panel is not in the HTML for some reason
    const email = prompt('Enter your email address to receive a password reset link:');
    if (email) sendReset(email);
  });
}

resetSendBtn?.addEventListener('click', () => sendReset(resetEmail?.value));
resetCancelBtn?.addEventListener('click', closeResetPanel);
resetEmail?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendReset(resetEmail.value); }
  if (e.key === 'Escape') { e.preventDefault(); closeResetPanel(); }
});

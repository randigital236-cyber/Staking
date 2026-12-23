// ============================================================
// RND STAKING - PIN-ALIVE.JS (v1, 23 Dec 2026)
// Tiny helper on every member page. It only remembers "the member is
// still using the site" (a time in this browser), so moving between
// pages never asks the Security PIN again.
// If the member was away from the site for more than 3 minutes, the time
// is NOT refreshed, so the next time the Dashboard opens it asks the PIN.
// No Firebase, no data sent anywhere.
// ============================================================
(function () {
    var AWAY_MS = 3 * 60 * 1000;
    function fresh() {
        try {
            if (!localStorage.getItem('rnd_pin_ok')) return false;
            var seen = Number(localStorage.getItem('rnd_pin_seen') || 0);
            return seen > 0 && Date.now() - seen <= AWAY_MS;
        } catch (e) { return false; }
    }
    function touch() {
        try { if (fresh()) localStorage.setItem('rnd_pin_seen', String(Date.now())); } catch (e) { /* ignore */ }
    }
    touch();
    setInterval(function () { if (document.visibilityState === 'visible') touch(); }, 20000);
    document.addEventListener('visibilitychange', touch);
    window.addEventListener('pagehide', touch);
})();

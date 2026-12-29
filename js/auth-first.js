/**
 * auth-first.js — "Sign up / Sign in first" workflow for SatLegal
 *
 * What it does
 *   Before the wizard analyses a query (Step 1 → Step 2) the visitor must have an
 *   account session. If not, the EXISTING auth modal opens (signup / login /
 *   forgot-password). Their typed description is kept and the analysis continues
 *   automatically right after they sign in.
 *
 * Design rules
 *   - Add-on only: wraps existing global functions; changes no database, schema,
 *     API contract, pricing or content. Uses the existing /api/auth/* endpoints.
 *   - Paywall behaviour is preserved: being signed in does NOT unlock a paid report.
 *   - Instant rollback: remove the <script src="/js/auth-first.js"> line in index.html.
 *   - Kill-switch without redeploy: set  authFirst:false  in the CMS flow config
 *     (sl_flow_config) to return to the old behaviour.
 */
(function () {
  'use strict';

  var SESSION_MS = 8 * 60 * 60 * 1000;   // server tokens live 8h (api/_db.js)
  var gateMode = false;

  /* ── helpers ─────────────────────────────────────────────────────────── */
  function cfg() {
    try { return JSON.parse(localStorage.getItem('sl_flow_config') || '{}'); } catch (e) { return {}; }
  }
  function enabled() { return cfg().authFirst !== false; }

  function tokenTs(tok) {
    try {
      var b64 = tok.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
      var parts = atob(b64).split(':');
      return parseInt(parts[parts.length - 1], 10);
    } catch (e) { return NaN; }
  }
  function validToken(t) {
    if (!t || t.indexOf('wizard_') === 0 || t.indexOf('.') < 0) return false;
    var ts = tokenTs(t);
    return !isNaN(ts) && (Date.now() - ts) < (SESSION_MS - 60000);
  }
  function currentToken() {
    return localStorage.getItem('sl_token') || localStorage.getItem('sl_auth_token') || '';
  }
  function isAuthed() {
    try { if (typeof W !== 'undefined' && W.isTester) return true; } catch (e) {}
    if (validToken(localStorage.getItem('sl_admin_token') || '')) return true;   // tester/admin
    return validToken(localStorage.getItem('sl_token') || '') ||
           validToken(localStorage.getItem('sl_auth_token') || '');
  }
  function say(msg, type) { if (typeof toast === 'function') toast(msg, type); }
  function el(id) { return document.getElementById(id); }

  function persistSession(u, token) {
    u = u || {};
    var name = u.name || '', email = u.email || '', phone = u.phone || '';
    try { W.name = name; W.email = email; W.phone = phone; } catch (e) {}
    var plan; try { plan = W.selectedPlan; } catch (e) {}
    localStorage.setItem('sl_user_session', JSON.stringify({ name: name, email: email, phone: phone, plan: plan, loggedIn: true, token: token }));
    localStorage.setItem('sl_user', JSON.stringify({ name: name, email: email, phone: phone, loggedIn: true }));
    localStorage.setItem('sl_auth_token', token);
    localStorage.setItem('sl_token', token);          // payments/API helpers read this key
    localStorage.setItem('sl_seen_account', '1');     // next visit defaults to "Login" tab
  }

  /* ── 1. Gate Step 1 ──────────────────────────────────────────────────── */
  var _s1 = window.s1;
  window.s1 = function () {
    if (!enabled() || isAuthed()) return _s1.apply(this, arguments);

    var ta = el('issueTa');
    var txt = ((ta && ta.value) || '').trim();
    if (txt.length < 15) return _s1.apply(this, arguments);   // original shows its own validation message

    try { sessionStorage.setItem('sl_pending_query', txt); } catch (e) {}
    openGate();
  };

  function openGate() {
    gateMode = true;
    var plan = {
      type: 'report', icon: '🔐',
      name: 'Create your free SatLegal account',
      description: 'Your description is saved. Sign in to continue to your analysis.',
      price: 0
    };
    if (typeof showAuthModal !== 'function') { gateMode = false; return; }
    showAuthModal(plan, 0);
    // Returning visitors default to Login; new visitors to Sign Up
    if (typeof switchAuthTab === 'function') switchAuthTab(localStorage.getItem('sl_seen_account') ? 'login' : 'signup');
    var t = el('authModalTitle');
    if (t) t.textContent = 'Sign up or sign in to start your analysis';
    var s = el('authModalSub');
    if (s) s.textContent = 'Free · takes about 30 seconds · your issue description is kept.';
    if (typeof gtag === 'function') gtag('event', 'auth_gate_shown', { step: 1 });
  }

  /* ── 2. Closing the gate must not jump into the paywall/steps ────────── */
  var _close = window.closeAuthModal;
  window.closeAuthModal = function () {
    if (gateMode) {
      gateMode = false;
      var mo = el('authModal');
      if (mo) mo.classList.remove('open');
      if (typeof gtag === 'function') gtag('event', 'auth_gate_dismissed', { step: 1 });
      return;
    }
    return _close.apply(this, arguments);
  };

  /* ── 3. Signup must use an email (server requires it) ────────────────── */
  var _signup = window.authSignup;
  window.authSignup = function () {
    var f = el('signupUserId');
    var v = ((f && f.value) || '').trim();
    if (gateMode && v && v.indexOf('@') < 0) {
      if (typeof _sfErr === 'function') _sfErr('signupUserId', 'signupUserIdHint', 'Please sign up with your email address (you can add a mobile number later)');
      return;
    }
    return _signup.apply(this, arguments);
  };

  /* ── 4. After sign-in/up: continue straight into the analysis ────────── */
  var _success = window._authOnSuccess;
  window._authOnSuccess = function (userData, token) {
    if (!gateMode) return _success.apply(this, arguments);   // legacy paywall-time login untouched

    if (!token) {   // server unreachable (offline fallback) — cannot create a real session
      say('Could not reach the server. Please check your connection and try again.', 'err');
      return;
    }
    gateMode = false;
    persistSession(userData, token);
    var mo = el('authModal');
    if (mo) mo.classList.remove('open');
    if (typeof gtag === 'function') gtag('event', 'auth_gate_passed', { step: 1 });

    var first = ((userData && userData.name) || '').split(' ')[0];
    say('✅ Welcome' + (first ? ' ' + first : '') + '! Starting your analysis…');

    var saved = '';
    try { saved = sessionStorage.getItem('sl_pending_query') || ''; sessionStorage.removeItem('sl_pending_query'); } catch (e) {}
    var ta = el('issueTa');
    if (ta && saved && !ta.value.trim()) { ta.value = saved; if (typeof updCC === 'function') updCC(); }
    setTimeout(function () { window.s1(); }, 250);   // authed now → original s1 runs
  };

  /* ── 5. Keep the paywall exactly as before for signed-in users ───────────
   * Legacy code treats any real token as "skip payment, show report".
   * Here a signed-in user still sees the plan cards when payment is required. */
  var _choicePopup = window.showActionChoicePopup;
  window.showActionChoicePopup = async function () {
    if (!enabled() || !isAuthed()) return _choicePopup.apply(this, arguments);

    var fc = cfg();
    try {
      var r = await fetch('/api/admin/config');
      var d = await r.json();
      if (d.success && d.config && Object.keys(d.config).length) {
        fc = d.config;
        localStorage.setItem('sl_flow_config', JSON.stringify(fc));
      }
    } catch (e) {}
    var payRequired = (fc.paymentRequired !== undefined ? fc.paymentRequired : true) && !fc.freeReportAccess;
    var paid = sessionStorage.getItem('sl_session_paid') === '1';
    if (!payRequired || paid) return _choicePopup.apply(this, arguments);   // legacy shortcut → report

    // Payment required: capture contact, show plan cards (same as the logged-out path)
    var qe = el('quick-email'), qp = el('quick-phone');
    try {
      if (qe && qe.value.trim()) W.email = qe.value.trim();
      if (qp && qp.value.trim()) W.phone = qp.value.trim();
    } catch (e) {}
    renderPlanCards();
    el('actionChoiceModal').classList.add('open');
  };

  var _selectChoice = window.selectActionChoice;
  window.selectActionChoice = function (plan) {
    if (!enabled() || !isAuthed()) return _selectChoice.apply(this, arguments);

    closeActionPopup();
    var amt = _effectivePrice(plan);
    W.selectedPlan = plan; W.selectedPlanAmt = amt;
    if (typeof gtag === 'function') gtag('event', 'plan_selected', { plan: plan.type || 'report', amount: amt });

    if (amt > 0) {                      // already signed in → straight to PayU, no second sign-in
      toast('Taking you to secure payment…');
      return initiatePayment(plan, amt);
    }
    var sess = {}; try { sess = JSON.parse(localStorage.getItem('sl_user_session') || '{}'); } catch (e) {}
    var uid = 'RPT-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 5).toUpperCase();
    setTimeout(function () { genReport(uid, sess); showStep(6); }, 300);
  };

  /* ── 6. Small trust line under the description box ───────────────────── */
  function addNote() {
    if (!enabled() || isAuthed()) return;
    var ta = el('issueTa');
    if (!ta || el('slAuthFirstNote')) return;
    var n = document.createElement('div');
    n.id = 'slAuthFirstNote';
    n.style.cssText = 'font-size:12px;color:#145214;background:#f0fbf0;border:1px solid #a8e8a4;border-radius:8px;padding:8px 12px;margin:8px 0';
    n.innerHTML = '🔐 A free account (about 30 seconds) is needed to start your analysis. Your description is saved while you sign in.';
    ta.parentNode.insertBefore(n, ta.nextSibling);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addNote); else addNote();
})();

/* Shared MediRoute API client. Tokens are tab-scoped and never written into app source. */
(function (global) {
  'use strict';
  const API = '/api';
  const TOKEN_KEY = 'mediroute.session.token';
  const ROLE_KEY = 'mediroute.session.role';
  let connected = false;
  let pollingStop = null;
  let writing = 0, writes = 0;

  function token() { try { return global.sessionStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
  function role() { try { return global.sessionStorage.getItem(ROLE_KEY) || ''; } catch { return ''; } }
  function setSession(result, roleName) {
    if (!result || !result.token) throw new Error('The server did not return a session token.');
    global.sessionStorage.setItem(TOKEN_KEY, result.token);
    global.sessionStorage.setItem(ROLE_KEY, roleName);
    return result;
  }
  function clearSession() {
    try { global.sessionStorage.removeItem(TOKEN_KEY); global.sessionStorage.removeItem(ROLE_KEY); } catch {}
  }
  async function request(path, options) {
    const opts = Object.assign({ method: 'GET', headers: {} }, options || {});
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const currentToken = token();
    if (currentToken) opts.headers.Authorization = 'Bearer ' + currentToken;
    const response = await fetch(API + path, Object.assign({ cache: 'no-store' }, opts));
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || ('MediRoute API request failed (' + response.status + ')'));
    connected = true;
    return payload;
  }
  // Escaped text, linked when the value is an email address or a phone number.
  function contactLink(value) {
    const text = String(value ?? ''), html = text.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return '<a href="mailto:' + html + '">' + html + '</a>';
    if (/^\+?[\d\s().-]+$/.test(text) && text.replace(/\D/g, '').length >= 3) return '<a href="tel:' + text.replace(/[^+\d]/g, '') + '">' + html + '</a>';
    return html;
  }
  // The home page's P / A / H route line, filled in as far as this trip has really got.
  function tripLine(status) {
    const step = { submitted: 0, searching: 0, assigned: 1, approaching: 1, at_pickup: 2, pickedup: 3, awaiting_hospital: 3, enroute: 4, arrived: 5, completed: 5 }[status];
    if (step === undefined) return '';
    const stops = [
      ['p', 'Patient', step < 3 ? (step === 2 ? 'Crew has arrived' : 'Request sent') : 'Picked up', true],
      ['a', 'Ambulance', ['Finding a crew', 'On the way to patient', 'At the pickup point', 'Patient on board', 'On the way to hospital', status === 'completed' ? 'Trip finished' : 'At the hospital'][step], step > 0],
      ['h', 'Hospital', status === 'awaiting_hospital' ? 'Asked, waiting for reply' : status === 'completed' ? 'Handover complete' : step === 5 ? 'Ambulance has arrived' : step === 4 ? 'Expecting the patient' : 'Not chosen yet', step === 5]
    ];
    const leg = i => (i === 0 ? (step ? 'done' : 'now') : i === 1 ? (step === 5 ? 'done' : step === 4 ? 'now' : '') : '');
    return '<ol class="trip-line" aria-label="Trip progress">' + stops.map(([key, name, note, on], i) =>
      '<li class="stop-' + key + (on ? ' on ' : ' ') + leg(i) + '"><b aria-hidden="true">' + key.toUpperCase() + '</b><strong>' + name + '</strong><span>' + note + '</span></li>').join('') + '</ol>';
  }
  // Pop-up question. Resolves false on cancel, true on yes, or the typed answer when `input` holds the field's attributes.
  function ask({ title, text = '', yes, danger = false, label = '', input }) {
    const box = document.createElement('dialog');
    box.className = 'ask';
    box.setAttribute('aria-labelledby', 'askTitle');
    box.innerHTML = '<form method="dialog"><h2 id="askTitle"></h2><p></p><label><span></span><input></label><div class="ask-actions"><button class="btn outline" type="button">Go back</button><button class="btn" value="yes"></button></div></form>';
    const [cancel, ok] = box.querySelectorAll('button'), field = box.querySelector('input');
    box.querySelector('h2').textContent = title;
    box.querySelector('p').textContent = text;
    ok.textContent = yes; ok.classList.add(danger ? 'danger' : 'primary');
    if (input) { box.querySelector('label span').textContent = label; Object.entries(input).forEach(([name, value]) => field.setAttribute(name, value)); }
    else field.parentElement.remove();
    cancel.onclick = () => box.close();
    document.body.append(box);
    return new Promise(resolve => {
      box.addEventListener('close', () => { box.remove(); resolve(box.returnValue === 'yes' && (input ? field.value : true)); });
      box.showModal();
    });
  }
  let offlineNotice = null;
  function showOffline(offline) {
    if (!global.document || offline === !!offlineNotice) return;
    if (!offline) { offlineNotice.remove(); offlineNotice = null; return; }
    offlineNotice = document.createElement('div');
    offlineNotice.setAttribute('role', 'alert');
    offlineNotice.textContent = 'Connection to MediRoute lost. This page may be out of date. Trying again…';
    offlineNotice.style.cssText = 'position:sticky;top:0;z-index:100;padding:12px 16px;background:#8f2433;color:#fff;font-size:14px;font-weight:600;text-align:center';
    document.body.prepend(offlineNotice);
  }
  if (global.document) document.querySelectorAll('.year').forEach(el => { el.textContent = new Date().getFullYear(); });
  const api = {
    contactLink, tripLine, ask,
    get connected() { return connected; },
    get role() { return role(); },
    get authenticated() { return !!token(); },
    request,
    patientLogin(identifier, password) { return request('/auth/patient/login', { method: 'POST', body: { identifier, password } }).then(r => setSession(r, 'patient')); },
    patientRegister(profile, password) { return request('/auth/patient/register', { method: 'POST', body: Object.assign({}, profile, { password }) }).then(r => setSession(r, 'patient')); },
    patientGuest(phone) { return request('/auth/patient/guest', { method: 'POST', body: { phone } }).then(r => setSession(r, 'patient')); },
    crewLogin(identifier, password) { return request('/auth/crew/login', { method: 'POST', body: { identifier, password } }).then(r => setSession(r, 'crew')); },
    crewRegister(profile, password) { return request('/auth/crew/register', { method: 'POST', body: Object.assign({}, profile, { password }) }).then(r => setSession(r, 'crew')); },
    hospitalLogin(identifier, password) { return request('/auth/hospital/login', { method: 'POST', body: { identifier, password } }).then(r => setSession(r, 'hospital')); },
    hospitalRegister(profile, password) { return request('/auth/hospital/register', { method: 'POST', body: Object.assign({}, profile, { password }) }).then(r => setSession(r, 'hospital')); },
    hospitalDirectory() { return request('/hospitals/directory'); },
    matchHospitals(patientAssessment, origin, emergencyId) { return request('/hospitals/match', { method: 'POST', body: { patientAssessment: patientAssessment || {}, origin: origin || null, emergencyId: emergencyId || null } }); },
    updateHospitalProfile(profile) { return request('/hospital/profile', { method: 'PATCH', body: profile }); },
    updateHospitalResources(resources) { return request('/hospital/resources', { method: 'PATCH', body: resources }); },
    updateHospitalStatus(status) { return request('/hospital/status', { method: 'PATCH', body: { status } }); },
    createHospitalReferral(emergencyId, payload) { return request('/emergencies/' + encodeURIComponent(emergencyId) + '/hospital-referrals', { method: 'POST', body: payload }); },
    respondHospitalReferral(referralId, decision, reason, acknowledgeGaps = false) { return request('/hospital/referrals/' + encodeURIComponent(referralId) + '/respond', { method: 'POST', body: { decision, reason, acknowledgeGaps: acknowledgeGaps === true } }); },
    receiveHospitalReferral(referralId, bloodUsed) { return request('/hospital/referrals/' + encodeURIComponent(referralId) + '/receive', { method: 'POST', body: { bloodUsed: bloodUsed || {} } }); },
    dischargeHospitalReferral(referralId) { return request('/hospital/referrals/' + encodeURIComponent(referralId) + '/discharge', { method: 'POST', body: {} }); },
    createHospitalAdmission(admission) { return request('/hospital/admissions', { method: 'POST', body: admission }); },
    dischargeHospitalAdmission(admissionId) { return request('/hospital/admissions/' + encodeURIComponent(admissionId) + '/discharge', { method: 'POST', body: {} }); },
    snapshot() { return request('/snapshot'); },
    savePatientProfile(profile) { return request('/patient/profile', { method: 'PATCH', body: profile }); },
    createEmergency(emergency) { return request('/emergencies', { method: 'POST', body: emergency }); },
    updateEmergency(id, patch) { return request('/emergencies/' + encodeURIComponent(id), { method: 'PATCH', body: patch }); },
    // Shows a change at once, then sends it; undo() puts the old state back if the server refuses.
    async optimistic(apply, send, undo) {
      writing++; writes++;
      try { apply(); return await send(); }
      catch (error) { undo(error); throw error; }
      finally { writing--; }
    },
    updateCrewStatus(status) { return request('/crew/status', { method: 'PATCH', body: { status } }); },
    updateCrewLocation(location) { return request('/crew/location', { method: 'POST', body: location }); },
    heartbeatCrew() { return request('/crew/heartbeat', { method: 'POST', body: {} }); },
    async logout() {
      try { await request('/auth/logout', { method: 'POST', body: {} }); } finally { clearSession(); }
    },
    startPolling(callback, intervalMs) {
      if (pollingStop) pollingStop();
      let stopped = false, timer = null, inFlight = false;
      const interval = Math.max(700, Number(intervalMs) || 1200);
      async function poll() {
        if (stopped || inFlight || !token()) return schedule();
        inFlight = true;
        try {
          const before = writes, snapshot = await api.snapshot();
          // A snapshot requested before a local change would briefly bring the old state back.
          showOffline(false);
          if (!writing && before === writes) callback(snapshot);
        }
        catch (error) {
          connected = false;
          if (error && /session|sign in/i.test(error.message || '')) callback({ sessionExpired: true, error: error.message });
          else { showOffline(true); if (global.console && console.debug) console.debug('MediRoute sync temporarily unavailable:', error.message); }
        } finally { inFlight = false; schedule(); }
      }
      function schedule() { if (!stopped) timer = global.setTimeout(poll, interval); }
      poll();
      pollingStop = function () { stopped = true; if (timer) global.clearTimeout(timer); };
      return pollingStop;
    },
    stopPolling() { if (pollingStop) pollingStop(); pollingStop = null; showOffline(false); }
  };
  global.MediRouteSync = api;
})(window);

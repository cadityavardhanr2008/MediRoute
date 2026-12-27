(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const safe = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const views = ['homeView', 'registerView', 'loginView', 'dashboardView', 'updateView'];
  const maps = { register: null, update: null, tracking: null, overview: null };
  let activeDashboardPage = 'overview';
  let snapshot = null;
  let stopPolling = null;
  let selectedReferralId = null;
  let hospitalsDirectory = [];
  let toastTimer = null;
  let knownPendingReferralIds = new Set();
  let hasInitialHospitalSnapshot = false;

  const titles = { homeView: 'Hospital Portal', registerView: 'Register your hospital', loginView: 'Hospital sign in', updateView: 'Update hospital details', overview: 'Hospital overview', referrals: 'Referrals', tracking: 'Live tracking', admissions: 'Patients and admissions', resources: 'Hospital and resources' };
  function showView(id) {
    document.title = titles[id === 'dashboardView' ? activeDashboardPage : id] + ' | MediRoute';
    views.forEach(view => $(view)?.classList.toggle('hidden', view !== id));
    document.querySelector('main.container')?.classList.toggle('dashboard-active', id === 'dashboardView');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => {
      const key = id === 'registerView' ? 'register' : id === 'updateView' ? 'update' : null;
      if (key && maps[key]?.map) maps[key].map.invalidateSize(true);
      if (id === 'dashboardView') {
        renderTrackingMap('hospitalOverviewMap', 'hospitalOverviewStatus', 'overview');
        renderTrackingMap('hospitalTrackingMap', 'hospitalTrackingStatus', 'tracking');
      }
    }, 240);
  }
  function message(id, value) {
    const el = $(id); if (!el) return;
    el.textContent = value || ''; el.classList.toggle('hidden', !value);
  }
  function toast(value, kind) {
    const el = $('toast'); if (!el) return;
    el.textContent = value; el.classList.remove('hidden'); el.classList.toggle('error', kind === 'error');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), kind === 'error' ? 7000 : 3600);
  }
  function validPoint(lat, lng) {
    const a = Number(lat), b = Number(lng);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0);
  }
  function formDataObject(form) {
    const out = {};
    const fd = new FormData(form);
    const arrays = new Set(['specialties', 'services', 'equipment', 'bloodGroups']);
    for (const [key, value] of fd.entries()) {
      if (arrays.has(key)) (out[key] ||= []).push(value);
      else out[key] = value;
    }
    form.querySelectorAll('input[type="number"]').forEach(input => {
      if (input.name && !input.disabled) out[input.name] = Number(input.value || 0);
    });
    arrays.forEach(key => { out[key] ||= []; });
    return out;
  }
  function resourcePayload(data) {
    const out = {};
    const keys = [
      'totalBeds','availableBeds','occupiedBeds','reservedBeds','icuBeds','availableIcuBeds','emergencyBeds','availableEmergencyBeds',
      'traumaBeds','availableTraumaBeds','isolationBeds','availableIsolationBeds','equipment','bloodGroups',
      'specialties','services','doctorDetails','otherEquipment','rareBloodGroups'
    ];
    for (const key of keys) if (data[key] !== undefined) out[key] = data[key];
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith('equipmentQty_') || key.startsWith('bloodUnits_') || key.startsWith('equipmentOperational_')) out[key] = value;
    }
    return out;
  }
  function syncConditionalResourceFields(form) {
    if (!form) return;
    for (const group of ['equipment', 'bloodGroups', 'directEquipment', 'directBloodGroups']) {
      const selected = new Set([...form.querySelectorAll(`input[type="checkbox"][name="${group}"]:checked`)].map(input => input.value));
      form.querySelectorAll(`[data-resource-field="${group}"]`).forEach(panel => {
        const active = selected.has(panel.dataset.resourceName || '');
        panel.hidden = !active;
        panel.classList.toggle('hidden', !active);
        panel.querySelectorAll('input, select, textarea').forEach(control => {
          control.disabled = !active;
          if (control.type === 'number') control.required = active;
        });
      });
    }
  }

  function bindConditionalResourceFields(form) {
    if (!form) return;
    form.addEventListener('change', event => {
      if (event.target.matches('input[type="checkbox"][name="equipment"], input[type="checkbox"][name="bloodGroups"], input[type="checkbox"][name="directEquipment"], input[type="checkbox"][name="directBloodGroups"]')) {
        syncConditionalResourceFields(form);
      }
    });
    syncConditionalResourceFields(form);
  }

  function validateSelectedResources(data) {
    for (const name of data.equipment || []) {
      const count = Number(data[`equipmentQty_${name}`] || 0);
      if (!Number.isInteger(count) || count < 1) return `Enter at least 1 unit for ${name}.`;
    }
    for (const group of data.bloodGroups || []) {
      const count = Number(data[`bloodUnits_${group}`] || 0);
      if (!Number.isInteger(count) || count < 1) return `Enter at least 1 available unit for blood group ${group}.`;
    }
    return '';
  }

  function validateBedCounts(data) {
    const total = Number(data.totalBeds || 0), available = Number(data.availableBeds || 0);
    const occupied = Number(data.occupiedBeds || 0), reserved = Number(data.reservedBeds || 0);
    if (available + occupied + reserved > total) return 'Available, occupied and reserved beds cannot exceed total bed capacity.';
    const categories = [
      ['ICU', 'icuBeds', 'availableIcuBeds'],
      ['Emergency', 'emergencyBeds', 'availableEmergencyBeds'],
      ['Trauma', 'traumaBeds', 'availableTraumaBeds'],
      ['Isolation', 'isolationBeds', 'availableIsolationBeds']
    ];
    let categoryTotal = 0, categoryAvailable = 0;
    for (const [label, totalKey, availableKey] of categories) {
      const categoryTotalValue = Number(data[totalKey] || 0), categoryAvailableValue = Number(data[availableKey] || 0);
      if (categoryAvailableValue > categoryTotalValue) return `Available ${label.toLowerCase()} beds cannot exceed its total.`;
      categoryTotal += categoryTotalValue; categoryAvailable += categoryAvailableValue;
    }
    if (categoryTotal > total) return 'Specialist bed totals cannot exceed the hospital total.';
    if (categoryAvailable > available) return 'Specialist available beds cannot exceed total available beds.';
    return '';
  }

  function fillForm(form, profile, resources) {
    if (!form) return;
    const values = { ...(profile || {}) };
    const r = resources || {};
    values.totalBeds = r.totalBeds ?? 0;
    values.availableBeds = r.availableBeds ?? 0;
    values.occupiedBeds = r.occupiedBeds ?? 0;
    values.reservedBeds = r.reservedBeds ?? 0;
    for (const [key, item] of Object.entries(r.categories || {})) {
      if (key === 'general') continue;
      const prefix = key === 'icu' ? 'Icu' : key[0].toUpperCase() + key.slice(1);
      values[`${key}Beds`] = item.total ?? 0;
      values[`available${prefix}Beds`] = item.available ?? 0;
    }
    for (const item of (r.equipment || [])) {
      values[`equipmentQty_${item.name}`] = item.total ?? item.available ?? 0;
      values[`equipmentOperational_${item.name}`] = item.operational === false ? 'false' : 'true';
    }
    for (const item of (r.bloodGroups || [])) values[`bloodUnits_${item.group}`] = item.units ?? item.available ?? 0;
    Object.entries(values).forEach(([key, value]) => {
      const controls = form.querySelectorAll(`[name="${CSS.escape(key)}"]`);
      controls.forEach(control => {
        if (control.type === 'checkbox') control.checked = Array.isArray(value) && value.includes(control.value);
        else if (control.type !== 'password' && control.name !== 'confirmPassword' && value !== undefined && value !== null) control.value = value;
      });
    });
    for (const arrayKey of ['specialties','services','equipment','bloodGroups']) {
      const raw = r[arrayKey] || profile?.[arrayKey] || [];
      // Inventory rows are objects in the shared API (`{name, total, ...}`),
      // while the HTML checkboxes use string values. Normalise them before
      // restoring the edit form so saved selections and their quantity panels
      // remain visible when an administrator opens Update Hospital Details.
      const selected = raw.map(item => typeof item === 'string' ? item :
        arrayKey === 'equipment' ? item?.name : arrayKey === 'bloodGroups' ? item?.group : '').filter(Boolean);
      form.querySelectorAll(`input[type="checkbox"][name="${arrayKey}"]`).forEach(input => input.checked = selected.includes(input.value));
    }
    syncConditionalResourceFields(form);
  }

  async function loadDirectory() { hospitalsDirectory = []; }

  function setPoint(prefix, lat, lng, label, source = 'map-pin', reverse = false) {
    if (!validPoint(lat, lng)) return;
    const state = maps[prefix]; if (!state) return;
    const point = [Number(lat), Number(lng)];
    if (!state.marker) {
      state.marker = L.marker(point, { draggable: true }).addTo(state.map);
      state.marker.on('dragend', async () => {
        const p = state.marker.getLatLng(); setPoint(prefix, p.lat, p.lng, 'Marker moved. Selected coordinates updated.', 'map-pin', true);
      });
    } else state.marker.setLatLng(point);
    state.map.setView(point, Math.max(state.map.getZoom(), 15));
    $(`${prefix}Latitude`).value = Number(lat).toFixed(7);
    $(`${prefix}Longitude`).value = Number(lng).toFixed(7);
    $(`${prefix}LocationSource`).value = source;
    $(`${prefix}MapStatus`).textContent = label || `Selected: ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
    if (reverse && window.MediRouteMaps?.reverseGeocode) {
      window.MediRouteMaps.reverseGeocode({ lat, lng }).then(result => {
        const form = $(`${prefix}Form`);
        if (!form) return;
        if (result.displayName) form.elements.address.value = result.displayName;
        const a = result.address || {};
        if (a.city || a.town || a.village || a.suburb || result.locality) form.elements.city.value = a.city || a.town || a.village || a.suburb || result.locality;
        if (a.state_district || a.county) form.elements.district.value = a.state_district || a.county;
        if (a.state) form.elements.state.value = a.state;
        if (a.postcode) form.elements.pin.value = a.postcode;
      }).catch(() => {});
    }
  }
  function initLocationMap(prefix, mapId) {
    if (!window.L || maps[prefix]?.map) return;
    const element = $(mapId); if (!element) return;
    const map = L.map(element, { scrollWheelZoom: true }).setView([17.985, 79.59], 12);
    if (window.MediRouteMaps?.addMapBaseLayer) window.MediRouteMaps.addMapBaseLayer(map, `${prefix}MapStatus`);
    else L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    maps[prefix] = { map, marker: null };
    map.on('click', event => setPoint(prefix, event.latlng.lat, event.latlng.lng, 'Map point selected. Drag marker to refine the hospital entrance.', 'map-pin', true));
    map.invalidateSize(true);
  }
  function refreshMap(prefix, profile) {
    initLocationMap(prefix, `${prefix === 'register' ? 'register' : 'update'}HospitalMap`);
    const item = maps[prefix]; if (!item?.map) return;
    const lat = profile?.lat ?? profile?.latitude;
    const lng = profile?.lng ?? profile?.longitude;
    if (validPoint(lat, lng)) setPoint(prefix, lat, lng, 'Saved hospital location loaded. Confirm the entrance pin.', profile?.locationSource || 'saved');
    else item.map.setView([17.985, 79.59], 12);
    setTimeout(() => item.map.invalidateSize(true), 250);
  }
  function bindMapControls(prefix) {
    const searchButton = $(`${prefix}MapSearchBtn`);
    searchButton?.addEventListener('click', async () => {
      const query = $(`${prefix}MapSearch`).value.trim();
      if (query.length < 3) { $(`${prefix}MapStatus`).textContent = 'Enter at least 3 characters to search an address or landmark.'; return; }
      try {
        $(`${prefix}MapStatus`).textContent = 'Searching map locations…';
        const results = await window.MediRouteMaps.searchPlaces(query, { limit: 5 });
        if (!results.length) throw new Error('No matching location found. Try a nearby landmark or select the map manually.');
        const result = results[0];
        setPoint(prefix, result.lat, result.lng, `Location found: ${result.displayName}`, 'address-search');
        const form = $(`${prefix}Form`);
        form.elements.address.value = result.displayName;
        const a = result.address || {};
        form.elements.city.value = a.city || a.town || a.village || a.suburb || result.locality || form.elements.city.value;
        form.elements.district.value = a.state_district || a.county || form.elements.district.value;
        form.elements.state.value = a.state || form.elements.state.value || 'Telangana';
        form.elements.pin.value = a.postcode || form.elements.pin.value;
      } catch (error) { $(`${prefix}MapStatus`).textContent = error.message; }
    });
    $(`${prefix}UseLocation`)?.addEventListener('click', () => {
      const status = $(`${prefix}MapStatus`);
      if (!window.isSecureContext && location.hostname !== 'localhost') { status.textContent = 'Device location requires HTTPS. Open this portal using the MediRoute HTTPS address.'; return; }
      if (!navigator.geolocation) { status.textContent = 'This browser does not support device location.'; return; }
      status.textContent = 'Getting a precise device location…';
      navigator.geolocation.getCurrentPosition(async position => {
        const { latitude, longitude, accuracy } = position.coords;
        setPoint(prefix, latitude, longitude, `Device location selected (reported accuracy ±${Math.round(accuracy)} m). Refine the hospital entrance if needed.`, 'device-location', true);
      }, error => { status.textContent = error.code === 1 ? 'Location permission was denied. Allow location access or select a map point.' : 'Could not obtain device location. Use address search or map selection.'; }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
    });
  }
  function bindDirectoryClaim() { /* No pre-seeded directory records are used in clean demonstrations. */ }

  function resourceRows(profile) {
    const r = profile.resources || {};
    const rows = [];
    rows.push(['Total beds', r.totalBeds ?? 0], ['Available beds', r.availableBeds ?? 0], ['Reserved beds', r.reservedBeds ?? 0], ['Occupied beds', r.occupiedBeds ?? 0]);
    for (const [key, label] of [['general','General'],['icu','ICU'],['emergency','Emergency'],['trauma','Trauma'],['isolation','Isolation']]) {
      const c = r.categories?.[key]; if (c) rows.push([`${label} beds`, `${c.available} available · ${c.reserved} reserved · ${c.occupied} occupied / ${c.total} total`]);
    }
    return rows;
  }
  function dashboardHtml(profile) {
    const r = profile.resources || {};
    const details = [
      ['Contact', profile.contactName], ['Phone', profile.phone], ['Email', profile.email], ['Registration / license', profile.license],
      ['Address', [profile.address, profile.city, profile.state, profile.pin].filter(Boolean).join(', ')], ['Emergency contact', profile.emergencyPhone],
      ['Verification', profile.verificationStatus === 'verified' ? 'Verified' : 'Self-reported · verification pending'],
      ['Hospital location', 'Independently selected during registration']
    ];
    $('dashboardName').textContent = profile.hospitalName || 'Hospital dashboard';
    $('hospitalSidebarName').textContent = profile.hospitalName || 'Hospital account';
    $('dashboardLocation').textContent = [profile.address, profile.city, profile.state, profile.pin].filter(Boolean).join(', ');
    $('statTotalBeds').textContent = r.totalBeds ?? 0;
    $('statAvailableBeds').textContent = r.availableBeds ?? 0;
    $('profileDetails').innerHTML = details.map(([k,v]) => `<div class="detail-item"><small>${safe(k)}</small><span>${window.MediRouteSync.contactLink(v || 'Not provided')}</span></div>`).join('');
    $('bedDetails').innerHTML = resourceRows(profile).map(([k,v]) => `<div class="resource-row"><span>${safe(k)}</span><strong>${safe(v)}</strong></div>`).join('');
    $('doctorDetailsView').innerHTML = [
      ['Specialties', (r.specialties || []).join(', ') || 'None recorded'],
      ['Doctor / roster notes', r.doctorDetails || 'No doctor roster notes'],
      ['Emergency services', (r.services || []).join(', ') || 'None recorded']
    ].map(([k,v]) => `<div class="resource-row"><span>${safe(k)}</span><strong>${safe(v)}</strong></div>`).join('');
    $('equipmentDetailsView').innerHTML = (r.equipment || []).map(x => `<div class="resource-row"><span>${safe(x.name)}${x.operational === false ? ' · out of service' : ''}</span><strong>${x.available} available · ${x.reserved} reserved · ${x.inUse} in use / ${x.total} total</strong></div>`).join('') || '<div class="resource-row"><span>Equipment</span><strong>None recorded</strong></div>';
    $('bloodGroupsDetailsView').innerHTML = (r.bloodGroups || []).map(x => `<span class="service-chip">${safe(x.group)}: ${x.available} available · ${x.reserved} reserved / ${x.units} total</span>`).join('') || '<span class="service-chip empty-chip">No blood inventory recorded</span>';
    $('servicesDetailsView').innerHTML = (r.services || []).map(x => `<span class="service-chip">${safe(x)}</span>`).join('') || '<span class="service-chip empty-chip">No services selected</span>';
    $('hospitalOperationalStatus').value = profile.operationalStatus || 'accepting';
    const updated = profile.resourcesUpdatedAt ? new Date(profile.resourcesUpdatedAt).toLocaleString() : 'Not updated';
    const ageHours = profile.resourcesUpdatedAt ? (Date.now() - Date.parse(profile.resourcesUpdatedAt)) / 3600000 : Infinity;
    $('lastUpdated').textContent = `Hospital-reported resources last updated: ${updated}. ${profile.verificationStatus === 'verified' ? 'Facility verification completed.' : 'Facility and resource information is self-reported; independent verification is pending.'}${ageHours > 24 ? ' Your numbers are more than 24 hours old. Update them to get new referrals.' : ''}`;
    const active = (snapshot?.referrals || []).filter(ref => ['accepted', 'arrived'].includes(ref.status));
    const pending = (snapshot?.referrals || []).filter(ref => ref.status === 'pending');
    $('overviewReadiness').innerHTML = [
      `<div class="readiness-row"><span>General beds available</span><strong>${Number(r.categories?.general?.available ?? r.availableBeds ?? 0)}</strong></div>`,
      `<div class="readiness-row"><span>ICU beds available</span><strong>${Number(r.categories?.icu?.available || 0)}</strong></div>`,
      `<div class="readiness-row"><span>Operational status</span><strong>${safe((profile.operationalStatus || 'accepting').replace(/_/g, ' '))}</strong></div>`,
      `<div class="readiness-row"><span>Active incoming journeys</span><strong>${active.length}</strong></div>`
    ].join('');
    $('navPendingCount').textContent = String(pending.length);
    $('overviewPendingList').innerHTML = pending.length ? pending.slice(0, 4).map(ref => {
      const p = ref.emergency?.patient || {};
      return `<button class="overview-pending-item" type="button" data-overview-ref="${safe(ref.id)}"><span><strong>${safe(p.name || 'Patient')}</strong><small>${safe(ref.emergency?.assignment?.unit || 'Ambulance')} · ${safe(ref.emergency?.details?.type || 'Emergency')}</small></span><b>Review →</b></button>`;
    }).join('') : '<p class="muted small">No pending hospital requests. New referrals will appear here automatically.</p>';
    $('overviewPendingList').querySelectorAll('[data-overview-ref]').forEach(button => button.addEventListener('click', () => {
      selectedReferralId = button.dataset.overviewRef; showDashboardPage('referrals'); renderIncoming(snapshot?.referrals || []);
    }));
  }


  function referralInformationNotice() {
    return '<p class="notice warn small">The patient assessment is supplied by the referring ambulance crew. Resource availability is reported by this facility and may change; confirm clinical suitability and operational capacity before accepting.</p>';
  }

  function renderIncoming(referrals = []) {
    const host = $('hospitalIncoming');
    if (!referrals.length) {
      host.innerHTML = '<div class="empty"><div class="empty-icon">✓</div><h3>No incoming referrals</h3><p>Requests sent by registered MediRoute ambulance crews will appear here.</p></div>';
      $('incomingCount').textContent = '0 active'; return;
    }
    const activeCount = referrals.filter(r => !['discharged','cancelled','declined'].includes(r.status)).length;
    $('incomingCount').textContent = `${activeCount} active`;
    const orderedReferrals = [...referrals].sort((a, b) => {
      const priority = status => status === 'pending' ? 0 : ['accepted', 'arrived'].includes(status) ? 1 : status === 'received' ? 2 : 3;
      return priority(a.status) - priority(b.status) || String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
    });
    host.innerHTML = orderedReferrals.map(ref => {
      const e = ref.emergency || {};
      const status = ref.status;
      const patient = e.patient || {};
      const ass = e.patientAssessment || ref.patientAssessment || {};
      const needs = (ass.needs || []).join(', ') || 'No equipment requirements entered';
      const picked = selectedReferralId === ref.id;
      const gaps = ref.match?.missing || [];
      const bedAvailable = ref.match?.bedAvailable !== false;
      let actions = `<button class="btn btn-outline" data-track="${safe(ref.id)}">Track ambulance</button>`;
      if (status === 'pending') {
        actions += bedAvailable
          ? `<button class="btn btn-primary" data-accept="${safe(ref.id)}">Review & accept</button>`
          : `<button class="btn btn-light" disabled title="The requested bed category is not available">Required bed unavailable</button>`;
        actions += `<button class="btn btn-light" data-decline="${safe(ref.id)}">Decline</button>`;
      }
      if (status === 'arrived') actions += `<button class="btn btn-primary" data-receive="${safe(ref.id)}">Confirm patient received</button>`;
      if (status === 'received') actions += `<button class="btn btn-outline" data-discharge="${safe(ref.id)}">Record discharge / release resources</button>`;
      const scoreText = Number.isFinite(Number(ref.match?.score)) ? `${Math.round(Number(ref.match.score) * 100)}% reported match` : (gaps.length ? 'Resource gaps reported' : 'Resource profile matched');
      return `<article class="incoming-card ${status === 'pending' ? 'pending-card' : ''} ${picked ? 'selected' : ''}">
        <div class="incoming-card-head"><div><span class="eyebrow">${safe(ref.id)}</span><h3>${safe(patient.name || 'Patient')}</h3><p>${safe(e.details?.type || 'Medical emergency')} · ${safe(ref.hospitalName || '')}</p></div><span class="pill ${status === 'pending' ? 'amber' : status === 'declined' ? 'red' : 'green-pill'}">${safe(status.replace(/_/g,' '))}</span></div>
        ${['pending', 'accepted', 'arrived', 'received'].includes(status) ? window.MediRouteSync.tripLine(status === 'pending' ? 'awaiting_hospital' : e.status) : ''}
        <div class="incoming-facts"><div><small>Ambulance</small><strong>${safe(e.assignment?.unit || 'Not available')}</strong></div><div><small>Patient age / sex</small><strong>${safe(patient.age || '—')} / ${safe(patient.sex || '—')}</strong></div><div><small>Blood group</small><strong>${safe((ass.bloodGroups || []).join(', ') || patient.blood || 'Not recorded')}</strong></div><div><small>ETA</small><strong>${e.route?.etaMinutes == null ? (status === 'pending' ? 'Awaiting decision' : 'Pending route') : `${safe(e.route.etaMinutes)} min`}</strong></div></div>
        <p class="incoming-needs"><strong>Assessment:</strong> ${safe(ass.symptoms || e.details?.description || 'No symptom description')}<br><strong>Required care:</strong> ${safe(needs)}<br><strong>Bed:</strong> ${safe(ass.bedType || 'General')} · ${safe(ass.minBeds || 1)} requested</p>
        <div class="referral-match-summary"><strong>${safe(scoreText)}</strong><span>${Number(ref.match?.matchedCount || 0)} of ${Number(ref.match?.totalRequirements || 0)} tracked requirements reported available</span></div>
        ${referralInformationNotice()}${gaps.length ? `<p class="notice warn"><strong>Reported gaps:</strong> ${safe(gaps.join(', '))}${!bedAvailable ? '<br><strong>You cannot accept until this type of bed is free.</strong>' : '<br>Check these gaps before you accept.'}</p>` : ''}
        ${ref.resourceReservation?.unmetRequirements?.length ? `<p class="notice warn">Accepted with acknowledged gaps: ${safe(ref.resourceReservation.unmetRequirements.join(', '))}</p>` : ''}
        <div class="incoming-actions">${actions}</div>
        ${status === 'received' ? `<p class="muted small">${e.status === 'completed' ? 'Crew handover also confirmed. Transfer is complete.' : 'Patient receipt recorded. Waiting for ambulance crew handover confirmation.'}</p>` : ''}
      </article>`;
    }).join('');
    host.querySelectorAll('[data-track]').forEach(b => b.addEventListener('click', () => {
      selectedReferralId = b.dataset.track; renderIncoming(referrals); showDashboardPage('tracking'); renderTrackingMaps();
    }));
    host.querySelectorAll('[data-accept]').forEach(b => b.addEventListener('click', () => referralDecision(b.dataset.accept, 'accepted')));
    host.querySelectorAll('[data-decline]').forEach(b => b.addEventListener('click', async () => {
      const reason = await window.MediRouteSync.ask({ title: 'Decline this referral?', text: 'The crew will choose another hospital.', yes: 'Decline', danger: true, label: 'Reason (optional)', input: { value: 'Capacity or service unavailable', maxlength: 300 } });
      if (reason === false) return;
      referralDecision(b.dataset.decline, 'declined', reason || 'Hospital declined this referral.');
    }));
    host.querySelectorAll('[data-receive]').forEach(b => b.addEventListener('click', () => receiveReferral(b.dataset.receive)));
    host.querySelectorAll('[data-discharge]').forEach(b => b.addEventListener('click', () => dischargeReferral(b.dataset.discharge)));
  }

  function trackingMapIcon(letter) {
    const kind = letter.toLowerCase();
    return L.divIcon({ className: 'mediroute-map-icon-wrap', html: `<span class="mediroute-map-icon marker-${kind}">${letter}</span>`, iconSize: [38, 38], iconAnchor: [19, 19] });
  }
  function ensureTrackingMap(mapId, statusId, key) {
    const element = $(mapId); if (!element) return null;
    if (!window.L) { if ($(statusId)) $(statusId).textContent = 'The map did not load. Check your internet connection and reload the page.'; return null; }
    if (maps[key]) return maps[key];
    // Do not initialize Leaflet while the dashboard or page is hidden: a
    // zero-sized map can lock in a bad initial camera/fit until reloaded.
    if (!element.offsetWidth || !element.offsetHeight) return null;
    const center = validPoint(snapshot?.profile?.lat, snapshot?.profile?.lng) ? [Number(snapshot.profile.lat), Number(snapshot.profile.lng)] : [20.5937, 78.9629];
    const map = L.map(element, { scrollWheelZoom: true, preferCanvas: true }).setView(center, 12);
    if (window.MediRouteMaps?.addMapBaseLayer) window.MediRouteMaps.addMapBaseLayer(map, statusId);
    else L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    maps[key] = { map, markers: new Map(), routes: new Map(), hospitalMarker: null, hasInitialFit: false, lastRefIds: new Set() };
    return maps[key];
  }
  function renderTrackingMap(mapId = 'hospitalTrackingMap', statusId = 'hospitalTrackingStatus', key = 'tracking') {
    const state = ensureTrackingMap(mapId, statusId, key); if (!state) return;
    const referrals = (snapshot?.referrals || []).filter(ref => ['accepted', 'arrived'].includes(ref.status) && ['enroute', 'arrived'].includes(ref.emergency?.status));
    const profile = snapshot?.profile || {};
    const hospitalPoint = { lat: Number(profile.lat), lng: Number(profile.lng) };
    if (validPoint(hospitalPoint.lat, hospitalPoint.lng)) {
      if (!state.hospitalMarker) state.hospitalMarker = L.marker([hospitalPoint.lat, hospitalPoint.lng], { icon: trackingMapIcon('H'), keyboard: true, zIndexOffset: 900 }).addTo(state.map).bindTooltip('Hospital destination');
      else if (window.MediRouteMaps?.moveMarkerSmooth) window.MediRouteMaps.moveMarkerSmooth(state.hospitalMarker, hospitalPoint);
      else state.hospitalMarker.setLatLng([hospitalPoint.lat, hospitalPoint.lng]);
    }

    const liveIds = new Set(); const bounds = [];
    referrals.forEach(ref => {
      liveIds.add(ref.id);
      const emergency = ref.emergency || {};
      const point = emergency.ambulanceLocation;
      const pickup = emergency.pickupLocation?.coords;
      const selected = ref.id === selectedReferralId;
      if (validPoint(point?.lat, point?.lng)) {
        const pos = [Number(point.lat), Number(point.lng)]; bounds.push(pos);
        const keyId = `${ref.id}:A`;
        let marker = state.markers.get(keyId);
        if (!marker) {
          marker = L.marker(pos, { icon: trackingMapIcon('A'), keyboard: true, zIndexOffset: selected ? 700 : 500 }).addTo(state.map);
          marker.bindTooltip(safe(`${emergency.assignment?.unit || 'Ambulance'} · ${emergency.patient?.name || 'Patient'}`));
          marker.on('click', () => { selectedReferralId = ref.id; renderTrackingMaps(); });
          state.markers.set(keyId, marker);
        } else {
          if (window.MediRouteMaps?.moveMarkerSmooth) window.MediRouteMaps.moveMarkerSmooth(marker, { lat: pos[0], lng: pos[1] });
          else marker.setLatLng(pos);
          marker.setZIndexOffset(selected ? 700 : 500);
        }
      }
      if (validPoint(pickup?.lat, pickup?.lng)) {
        const pos = [Number(pickup.lat), Number(pickup.lng)]; bounds.push(pos);
        const keyId = `${ref.id}:P`;
        let marker = state.markers.get(keyId);
        if (!marker) { marker = L.marker(pos, { icon: trackingMapIcon('P'), keyboard: true, zIndexOffset: 300 }).addTo(state.map).bindTooltip(safe(`Pickup · ${emergency.patient?.name || 'Patient'}`)); state.markers.set(keyId, marker); }
        else if (window.MediRouteMaps?.moveMarkerSmooth) window.MediRouteMaps.moveMarkerSmooth(marker, { lat: pos[0], lng: pos[1] });
        else marker.setLatLng(pos);
      }
      const geometry = emergency.route?.geometry;
      if (Array.isArray(geometry) && geometry.length > 1) {
        const latLngs = geometry.map(item => Array.isArray(item) ? [Number(item[0]), Number(item[1])] : [Number(item.lat), Number(item.lng)])
          .filter(item => Number.isFinite(item[0]) && Number.isFinite(item[1]) && Math.abs(item[0]) <= 90 && Math.abs(item[1]) <= 180);
        if (latLngs.length > 1) {
          const existing = state.routes.get(ref.id);
          const signature = latLngs.map(point => `${point[0].toFixed(6)},${point[1].toFixed(6)}`).join(';');
          if (!existing) {
            const line = L.polyline(latLngs, { color: selected ? '#176b87' : '#7e9aa8', weight: selected ? 6 : 4, opacity: selected ? 0.95 : 0.48 }).addTo(state.map);
            state.routes.set(ref.id, { line, signature });
          } else {
            if (existing.signature !== signature) { existing.line.setLatLngs(latLngs); existing.signature = signature; }
            existing.line.setStyle({ color: selected ? '#176b87' : '#7e9aa8', weight: selected ? 6 : 4, opacity: selected ? 0.95 : 0.48 });
          }
          latLngs.forEach(item => bounds.push(item));
        }
      }
    });

    for (const [keyId, marker] of state.markers) {
      const referralId = keyId.slice(0, -2);
      if (!liveIds.has(referralId)) { state.map.removeLayer(marker); state.markers.delete(keyId); }
    }
    for (const [referralId, route] of state.routes) {
      if (!liveIds.has(referralId)) { state.map.removeLayer(route.line); state.routes.delete(referralId); }
    }
    if (validPoint(hospitalPoint.lat, hospitalPoint.lng)) bounds.push([hospitalPoint.lat, hospitalPoint.lng]);

    const selectedRef = referrals.find(ref => ref.id === selectedReferralId) || referrals[0] || null;
    if (key === 'tracking') {
      if (selectedRef && selectedReferralId !== selectedRef.id) selectedReferralId = selectedRef.id;
      renderSelectedAmbulanceDetails(selectedRef);
    }
    const staleCount = referrals.filter(ref => {
      const at = Date.parse(ref.emergency?.ambulanceLocation?.at || '');
      return !Number.isFinite(at) || Date.now() - at > 45000;
    }).length;
    const status = referrals.length
      ? `${referrals.length} accepted ambulance${referrals.length === 1 ? '' : 's'} travelling to this hospital${staleCount ? ` · ${staleCount} location update${staleCount === 1 ? '' : 's'} stale or unavailable` : ' · live positions updating automatically'}.`
      : 'No ambulance is on its way right now.';
    if ($(statusId)) $(statusId).textContent = status;
    if (!state.hasInitialFit && bounds.length) {
      if (bounds.length > 1) state.map.fitBounds(bounds, { padding: [32, 32], maxZoom: 15 }); else state.map.setView(bounds[0], 14);
      state.hasInitialFit = true;
    }
    state.map.invalidateSize({ pan: false });
  }
  function renderSelectedAmbulanceDetails(ref) {
    const host = $('selectedAmbulanceDetails'); if (!host) return;
    if (!ref) {
      host.innerHTML = '<div class="empty"><div class="empty-icon"><svg class="icon" aria-hidden="true"><use href="/icons.svg#pin"></use></svg></div><h3>No accepted ambulance to track</h3><p>When a hospital accepts a referral, its ambulance appears here with patient and crew details.</p></div>';
      return;
    }
    const e = ref.emergency || {}, patient = e.patient || {}, assessment = e.patientAssessment || ref.patientAssessment || {};
    const location = e.ambulanceLocation;
    const lastUpdate = location?.at ? new Date(location.at).toLocaleString() : 'No GPS update received';
    const facts = [
      ['Patient', patient.name || 'Patient'], ['Age / sex', `${patient.age || '—'} / ${patient.sex || '—'}`],
      ['Emergency', e.details?.type || 'Medical emergency'], ['Ambulance unit', e.assignment?.unit || 'Not available'],
      ['Crew member', e.assignment?.crewName || 'Not available'], ['Crew phone', e.assignment?.phone || 'Not available'],
      ['Journey status', ref.status === 'arrived' ? 'Arrived at hospital' : 'En route to hospital'],
      ['Estimated arrival', e.route?.etaMinutes == null ? 'Not available' : `${e.route.etaMinutes} min`],
      ['Road distance', e.route?.distanceKm == null ? 'Not available' : `${Number(e.route.distanceKm).toFixed(1)} km`],
      ['Last GPS update', lastUpdate], ['Pickup location', e.pickupLocation?.address || 'Not recorded'],
      ['Blood group', (assessment.bloodGroups || []).join(', ') || patient.blood || 'Not recorded'],
      ['Symptoms', assessment.symptoms || e.details?.description || 'Not recorded'],
      ['Patient requirements', (assessment.needs || []).join(', ') || 'No additional requirements recorded'],
      ['Reported resource gaps', (ref.match?.missing || []).join(', ') || 'None reported']
    ];
    host.innerHTML = `<div class="selected-details-heading"><div><span class="eyebrow">Selected incoming journey</span><h3>${safe(patient.name || 'Patient')}</h3><p>${safe(e.assignment?.unit || 'Ambulance')} · ${safe(ref.id)}</p></div><span class="pill green-pill">${safe(ref.status.replace(/_/g,' '))}</span></div><div class="selected-details-grid">${facts.map(([label,value]) => `<div class="selected-detail"><small>${safe(label)}</small><strong>${label === 'Crew phone' ? window.MediRouteSync.contactLink(value) : safe(value || 'Not available')}</strong></div>`).join('')}</div><div class="selected-assessment"><strong>Clinical handover information</strong><p>Pulse: ${safe(assessment.pulse || '—')} · BP: ${safe(assessment.bp || '—')} · SpO₂: ${safe(assessment.spo2 || '—')}% · Temperature: ${safe(assessment.temp || '—')} · AVPU: ${safe(assessment.avpu || '—')}</p></div>`;
  }
  function renderTrackingMaps() {
    renderTrackingMap('hospitalOverviewMap', 'hospitalOverviewStatus', 'overview');
    renderTrackingMap('hospitalTrackingMap', 'hospitalTrackingStatus', 'tracking');
  }
  function fitAllTrackingMaps() {
    for (const key of ['overview', 'tracking']) {
      const state = maps[key]; if (!state) continue;
      const points = [];
      state.markers.forEach(marker => { const p = marker.getLatLng(); points.push([p.lat, p.lng]); });
      if (state.hospitalMarker) { const p = state.hospitalMarker.getLatLng(); points.push([p.lat, p.lng]); }
      if (points.length > 1) state.map.fitBounds(points, { padding: [32, 32], maxZoom: 15 });
      else if (points.length === 1) state.map.setView(points[0], 14);
    }
  }
  function toggleMenu(open) {
    document.querySelector('.hospital-sidebar').classList.toggle('menu-open', open);
    $('hospitalMenuBtn').setAttribute('aria-expanded', String(open));
  }
  function showDashboardPage(page) {
    activeDashboardPage = page; document.title = titles[page] + ' | MediRoute'; toggleMenu(false);
    document.querySelectorAll('[data-dashboard-page-panel]').forEach(panel => panel.classList.toggle('active', panel.dataset.dashboardPagePanel === page));
    document.querySelectorAll('[data-dashboard-page]').forEach(button => button.classList.toggle('active', button.dataset.dashboardPage === page));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => {
      if (page === 'overview') renderTrackingMap('hospitalOverviewMap', 'hospitalOverviewStatus', 'overview');
      if (page === 'tracking') renderTrackingMap('hospitalTrackingMap', 'hospitalTrackingStatus', 'tracking');
      maps[page === 'overview' ? 'overview' : page === 'tracking' ? 'tracking' : '']?.map?.invalidateSize({ pan: false });
    }, 120);
  }

  async function referralDecision(id, decision, reason) {
    const target = (snapshot?.referrals || []).find(ref => ref.id === id);
    if (decision === 'accepted' && target?.match?.bedAvailable === false) { toast('The requested bed category is not available. This referral cannot be accepted yet.', 'error'); return; }
    let acknowledgeGaps = false;
    if (decision === 'accepted' && target?.match?.missing?.length) {
      const gaps = target.match.missing.join('\n• ');
      const nonBedGaps = target.match.missing.filter(item => !/\bbed\b/i.test(item));
      if (nonBedGaps.length) {
        const acknowledged = await window.MediRouteSync.ask({ title: 'Accept with missing resources?', text: `This hospital does not currently report every requested resource:\n\n• ${gaps}\n\nThe requested bed category is available. Accept only if qualified hospital staff have reviewed the gaps and confirmed that the patient can be safely received.`, yes: 'Accept patient' });
        if (!acknowledged) return;
        acknowledgeGaps = true;
      }
    }
    try {
      await window.MediRouteSync.respondHospitalReferral(id, decision, reason, acknowledgeGaps);
      toast(decision === 'accepted' ? 'Referral accepted. Matching resources have been reserved.' : 'Referral declined. Ambulance crew can select another hospital.');
      await refreshSnapshot();
    } catch (error) { toast(error.message, 'error'); }
  }
  async function receiveReferral(id) {
    const referral = (snapshot?.referrals || []).find(item => item.id === id);
    const reservedBlood = referral?.resourceReservation?.blood || [];
    const bloodUsed = {};
    for (const item of reservedBlood) {
      const raw = await window.MediRouteSync.ask({ title: `${item.group} blood used`, text: `Enter 0 if none was used. ${item.units} reserved for this patient.`, yes: 'Continue', label: 'Units used', input: { type: 'number', value: 0, min: 0, max: item.units, step: 1, required: '' } });
      if (raw === false) return;
      const amount = Number(raw);
      if (!Number.isInteger(amount) || amount < 0 || amount > item.units) {
        toast(`Enter a whole number from 0 to ${item.units} for ${item.group}.`, 'error');
        return;
      }
      bloodUsed[item.group] = amount;
    }
    try {
      await window.MediRouteSync.receiveHospitalReferral(id, bloodUsed);
      toast('Patient receipt recorded. Beds and reusable equipment moved into occupied / in-use; unused blood units returned to availability.');
      await refreshSnapshot();
    } catch (error) { toast(error.message, 'error'); }
  }

  function changeStatusNow(record, status, send, key = 'status') {
    const previous = record[key];
    return window.MediRouteSync.optimistic(
      () => { record[key] = status; renderDashboard(); },
      send,
      () => { if (record[key] === status) record[key] = previous; renderDashboard(); });
  }
  async function dischargeReferral(id) {
    if (!await window.MediRouteSync.ask({ title: 'Record discharge?', text: 'This frees the bed and reusable equipment held for this patient.', yes: 'Record discharge' })) return;
    try {
      await changeStatusNow((snapshot?.referrals || []).find(ref => ref.id === id), 'discharged', () => window.MediRouteSync.dischargeHospitalReferral(id));
      toast('Discharge saved. The bed and equipment are free again.');
      await refreshSnapshot();
    } catch (error) { toast(error.message, 'error'); }
  }

  function renderDirectAdmissions(admissions = []) {
    const host = $('hospitalDirectAdmissions');
    if (!host) return;
    const active = admissions.filter(a => a.status === 'admitted');
    const history = admissions.slice(0, 12);
    $('directAdmissionCount').textContent = `${active.length} admitted`;
    host.innerHTML = history.length ? history.map(item => `<article class="incoming-card">
      <div class="incoming-top"><div><strong>${safe(item.caseReference)}</strong><p class="muted small">${safe(item.bedCategory === 'icu' ? 'ICU' : item.bedCategory)} bed · Admitted ${safe(new Date(item.admittedAt).toLocaleString())}</p></div><span class="pill ${item.status === 'admitted' ? 'green-pill' : ''}">${safe(item.status)}</span></div>
      <p class="muted small">Equipment in use: ${safe((item.equipment || []).map(x => `${x.name} × ${x.quantity}`).join(', ') || 'None')} · Blood consumed: ${safe((item.bloodUsed || []).map(x => `${x.group} × ${x.units}`).join(', ') || 'None')}</p>
      ${item.status === 'admitted' ? `<div class="incoming-actions"><button class="btn btn-outline" data-direct-discharge="${safe(item.id)}">Record discharge</button></div>` : `<p class="muted small">Discharged ${safe(item.dischargedAt ? new Date(item.dischargedAt).toLocaleString() : '')}</p>`}
    </article>`).join('') : '<div class="empty"><h3>No walk-in admissions recorded</h3><p>Record a non-MediRoute patient admission here. Bed and equipment availability updates immediately.</p></div>';
    host.querySelectorAll('[data-direct-discharge]').forEach(button => button.addEventListener('click', () => dischargeDirectAdmission(button.dataset.directDischarge)));
  }
  async function createDirectAdmission(event) {
    event.preventDefault();
    const form = $('directAdmissionForm');
    if (!form || form.dataset.submitting === 'true') return;
    const body = { caseReference: form.elements.caseReference.value.trim(), bedCategory: form.elements.bedCategory.value, equipment: [], bloodUsed: {} };
    for (const option of form.querySelectorAll('input[name="directEquipment"]:checked')) {
      const input = form.querySelector(`[data-direct-equipment="${CSS.escape(option.value)}"]`);
      const quantity = Number(input?.value || 0);
      const available = Number(input?.dataset.available || 0);
      if (!Number.isInteger(quantity) || quantity < 1) { toast(`Enter at least 1 ${option.value} unit to allocate.`, 'error'); input?.focus(); return; }
      if (quantity > available) { toast(`Only ${available} operational ${option.value} unit(s) are currently available.`, 'error'); input?.focus(); return; }
      body.equipment.push({ name: option.value, quantity });
    }
    for (const option of form.querySelectorAll('input[name="directBloodGroups"]:checked')) {
      const input = form.querySelector(`[data-direct-blood="${CSS.escape(option.value)}"]`);
      const units = Number(input?.value || 0);
      const available = Number(input?.dataset.available || 0);
      if (!Number.isInteger(units) || units < 1) { toast(`Enter at least 1 ${option.value} blood unit used.`, 'error'); input?.focus(); return; }
      if (units > available) { toast(`Only ${available} ${option.value} blood unit(s) are currently available.`, 'error'); input?.focus(); return; }
      body.bloodUsed[option.value] = units;
    }
    const submit = form.querySelector('button[type="submit"]');
    const originalLabel = submit?.textContent || 'Record walk-in admission';
    form.dataset.submitting = 'true';
    if (submit) { submit.disabled = true; submit.textContent = 'Recording admission…'; }
    try {
      const result = await window.MediRouteSync.createHospitalAdmission(body);
      form.reset(); syncConditionalResourceFields(form);
      await refreshSnapshot();
      toast(`Admission ${result.admission.caseReference} recorded. Hospital bed, equipment and blood availability updated.`);
    } catch (error) { toast(error.message, 'error'); }
    finally {
      form.dataset.submitting = 'false';
      if (submit) { submit.disabled = false; submit.textContent = originalLabel; }
    }
  }
  async function dischargeDirectAdmission(admissionId) {
    if (!await window.MediRouteSync.ask({ title: 'Record discharge?', text: 'This frees the bed and equipment held for this walk-in patient. Blood already used stays used.', yes: 'Record discharge' })) return;
    try {
      await changeStatusNow((snapshot?.admissions || []).find(item => item.id === admissionId), 'discharged', () => window.MediRouteSync.dischargeHospitalAdmission(admissionId));
      await refreshSnapshot();
      toast('Discharge saved. The bed and equipment are free again.');
    } catch (error) { toast(error.message, 'error'); }
  }

  function syncDirectAdmissionLimits(profile) {
    const form = $('directAdmissionForm');
    if (!form) return;
    const resources = profile?.resources || {};
    const equipment = new Map((resources.equipment || []).map(item => [item.name, item]));
    const blood = new Map((resources.bloodGroups || []).map(item => [item.group, item]));
    form.querySelectorAll('input[name="directEquipment"]').forEach(option => {
      const item = equipment.get(option.value);
      const available = item && item.operational !== false ? Math.max(0, Number(item.available) || 0) : 0;
      option.disabled = available < 1;
      option.title = available ? `${available} operational unit(s) available` : 'No operational units currently available';
      const quantity = form.querySelector(`[data-direct-equipment="${CSS.escape(option.value)}"]`);
      if (quantity) {
        quantity.max = String(available);
        quantity.placeholder = available ? `${available} available` : 'None available';
        quantity.dataset.available = String(available);
      }
    });
    form.querySelectorAll('input[name="directBloodGroups"]').forEach(option => {
      const item = blood.get(option.value);
      const available = item ? Math.max(0, Number(item.available) || 0) : 0;
      option.disabled = available < 1;
      option.title = available ? `${available} unit(s) in stock` : 'No units currently in stock';
      const quantity = form.querySelector(`[data-direct-blood="${CSS.escape(option.value)}"]`);
      if (quantity) {
        quantity.max = String(available);
        quantity.placeholder = available ? `${available} available` : 'None available';
        quantity.dataset.available = String(available);
      }
    });
  }

  function updateIncomingNotice(referrals = []) {
    const pending = referrals.filter(ref => ref.status === 'pending');
    const notice = $('incomingAlert');
    if (notice) {
      notice.classList.toggle('hidden', pending.length === 0);
      notice.textContent = pending.length === 1
        ? '1 ambulance referral is waiting for your hospital to accept or decline.'
        : pending.length > 1
          ? `${pending.length} ambulance referrals are waiting for your hospital to accept or decline.`
          : '';
    }
    const sync = $('incomingLastSync');
    if (sync) sync.textContent = `Last checked: ${new Date().toLocaleTimeString()} · automatic refresh is active`;
  }

  function rememberPendingReferrals(data, notifyNew = false) {
    const referrals = Array.isArray(data?.referrals) ? data.referrals : [];
    const pending = referrals.filter(ref => ref.status === 'pending');
    const currentIds = new Set(pending.map(ref => ref.id));
    const newlyArrived = pending.filter(ref => !knownPendingReferralIds.has(ref.id));
    if (notifyNew && hasInitialHospitalSnapshot && newlyArrived.length) {
      selectedReferralId = newlyArrived[0].id;
      const count = newlyArrived.length;
      toast(count === 1 ? 'New ambulance referral received. Review it in Incoming emergency referrals.' : `${count} new ambulance referrals received. Review them below.`);
    }
    knownPendingReferralIds = currentIds;
    hasInitialHospitalSnapshot = true;
    return newlyArrived;
  }

  function renderDashboard() {
    if (!snapshot?.profile) return;
    dashboardHtml(snapshot.profile);
    syncDirectAdmissionLimits(snapshot.profile);
    renderIncoming(snapshot.referrals || []);
    updateIncomingNotice(snapshot.referrals || []);
    renderTrackingMaps();
    renderDirectAdmissions(snapshot.admissions || []);
  }
  async function refreshSnapshot() {
    snapshot = await window.MediRouteSync.snapshot();
    if (snapshot.role !== 'hospital') throw new Error('This session is not a hospital account.');
    rememberPendingReferrals(snapshot, true);
    if (document.querySelector('#dashboardView:not(.hidden)')) renderDashboard();
    return snapshot;
  }
  function startPolling() {
    if (stopPolling) stopPolling();
    stopPolling = window.MediRouteSync.startPolling(data => {
      if (data?.sessionExpired) { stopPolling?.(); stopPolling = null; snapshot = null; showView('homeView'); toast('Hospital session expired. Please sign in again.'); return; }
      if (data?.role === 'hospital') {
        rememberPendingReferrals(data, true);
        snapshot = data;
        if (document.querySelector('#dashboardView:not(.hidden)')) renderDashboard();
      }
    }, 1300);
  }
  async function beginHospitalSession(data) {
    if (stopPolling) { stopPolling(); stopPolling = null; }
    snapshot = { role: 'hospital', profile: data.profile, referrals: [], admissions: [] };
    try {
      const fresh = await window.MediRouteSync.snapshot();
      if (fresh.role === 'hospital') snapshot = fresh;
      else throw new Error('Please sign in again.');
    } catch (error) {
      toast('Signed in, but the latest hospital requests could not be loaded: ' + error.message, 'error');
    }
    knownPendingReferralIds = new Set();
    rememberPendingReferrals(snapshot, false);
    renderDashboard(); showView('dashboardView'); showDashboardPage('overview');
    startPolling();
  }

  // Portal navigation and authentication.
  $('hospitalSidebarHome')?.addEventListener('click', event => { event.preventDefault(); showDashboardPage('overview'); });
  document.querySelectorAll('[data-dashboard-page]').forEach(button => button.addEventListener('click', () => showDashboardPage(button.dataset.dashboardPage)));
  document.querySelectorAll('[data-open-dashboard-page]').forEach(button => button.addEventListener('click', () => showDashboardPage(button.dataset.openDashboardPage)));
  $('openUpdateFromResources')?.addEventListener('click', openUpdate);
  $('hospitalMenuBtn').addEventListener('click', event => toggleMenu(event.currentTarget.getAttribute('aria-expanded') !== 'true'));
  $('fitTrackingMap')?.addEventListener('click', fitAllTrackingMaps);
  $('goRegister')?.addEventListener('click', async () => { $('registerForm').reset(); syncConditionalResourceFields($('registerForm')); message('registerError',''); await loadDirectory(); showView('registerView'); initLocationMap('register','registerHospitalMap'); });
  $('goLogin')?.addEventListener('click', () => { $('loginForm').reset(); message('loginError',''); showView('loginView'); });
  $('loginRegister')?.addEventListener('click', async () => { await loadDirectory(); showView('registerView'); initLocationMap('register','registerHospitalMap'); });
  document.querySelectorAll('[data-home]').forEach(b => b.addEventListener('click', () => showView('homeView')));
  bindConditionalResourceFields($('registerForm'));
  bindConditionalResourceFields($('updateForm'));
  bindConditionalResourceFields($('directAdmissionForm'));
  bindMapControls('register'); bindMapControls('update'); bindDirectoryClaim();
  $('directAdmissionForm')?.addEventListener('submit', createDirectAdmission);

  $('registerForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (form.dataset.submitting === 'true') return;
    message('registerError','');
    const data = formDataObject(form);
    if (data.password !== data.confirmPassword) return message('registerError','Passwords do not match.');
    if (!validPoint(data.latitude, data.longitude)) return message('registerError','Select the hospital location using address search, device location or the map.');
    if (data.locationSource === 'directory-reference') return message('registerError','The directory pin is approximate. Confirm the exact hospital entrance by moving/placing the map pin, searching the address, or detecting this device location.');
    const bedError = validateBedCounts(data);
    if (bedError) return message('registerError', bedError);
    const resourceError = validateSelectedResources(data);
    if (resourceError) return message('registerError', resourceError);
    const submitButton = form.querySelector('button[type="submit"]');
    const originalLabel = submitButton?.textContent || 'Create Hospital Account';
    form.dataset.submitting = 'true';
    if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Creating account…'; }
    try {
      const result = await window.MediRouteSync.hospitalRegister(data, data.password);
      form.reset(); syncConditionalResourceFields(form); await beginHospitalSession(result);
      toast('Hospital account created. Ambulance crews can find you now.');
    } catch (error) {
      message('registerError', error.message || 'Hospital registration could not be completed. Please review the details and try again.');
      $('registerError')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } finally {
      form.dataset.submitting = 'false';
      if (submitButton) { submitButton.disabled = false; submitButton.textContent = originalLabel; }
    }
  });
  $('loginForm')?.addEventListener('submit', async event => {
    event.preventDefault(); message('loginError','');
    const data = formDataObject(event.currentTarget);
    try { await beginHospitalSession(await window.MediRouteSync.hospitalLogin(data.username, data.password)); toast('Hospital login successful.'); }
    catch (error) { message('loginError', error.message); }
  });

  function openUpdate() {
    const p = snapshot?.profile; if (!p) return;
    const form = $('updateForm'); form.reset();
    fillForm(form, p, p.resources);
    form.elements.latitude.value = p.lat; form.elements.longitude.value = p.lng;
    form.elements.locationSource.value = p.locationSource || 'saved';
    refreshMap('update', p); showView('updateView');
  }
  $('updateButton')?.addEventListener('click', openUpdate);
  $('profileEdit')?.addEventListener('click', openUpdate);
  $('cancelUpdate')?.addEventListener('click', () => { renderDashboard(); showView('dashboardView'); });
  $('cancelUpdateTop')?.addEventListener('click', () => { renderDashboard(); showView('dashboardView'); });
  $('updateForm')?.addEventListener('submit', async event => {
    event.preventDefault(); message('updateError','');
    const form = event.currentTarget, data = formDataObject(form);
    if (!validPoint(data.latitude, data.longitude)) return message('updateError','Select a valid hospital map point before saving.');
    const bedError = validateBedCounts(data);
    if (bedError) return message('updateError', bedError);
    const resourceError = validateSelectedResources(data);
    if (resourceError) return message('updateError', resourceError);
    try {
      const profile = {};
      for (const key of ['hospitalName','license','contactName','designation','phone','email','emergencyPhone','address','city','district','state','pin','latitude','longitude','locationSource']) profile[key] = data[key];
      await window.MediRouteSync.updateHospitalProfile({ ...profile, ...resourcePayload(data) });
      await refreshSnapshot(); renderDashboard(); showView('dashboardView'); toast('Hospital profile and resources updated.');
    } catch (error) { message('updateError', error.message); }
  });
  $('refreshIncomingButton')?.addEventListener('click', async () => {
    const button = $('refreshIncomingButton');
    if (button) { button.disabled = true; button.textContent = 'Refreshing…'; }
    try {
      await refreshSnapshot();
      const count = (snapshot?.referrals || []).filter(ref => ref.status === 'pending').length;
      toast(count ? `${count} pending ambulance referral(s) loaded.` : 'No pending ambulance referrals at the moment.');
    } catch (error) { toast('Could not refresh incoming referrals: ' + error.message, 'error'); }
    finally { if (button) { button.disabled = false; button.textContent = 'Refresh requests'; } }
  });

  $('hospitalOperationalStatus')?.addEventListener('change', async event => {
    try { const status = event.target.value, result = await changeStatusNow(snapshot.profile, status, () => window.MediRouteSync.updateHospitalStatus(status), 'operationalStatus'); snapshot.profile = result.profile; renderDashboard(); toast('Hospital acceptance status updated.'); }
    catch (error) { event.target.value = snapshot?.profile?.operationalStatus || 'accepting'; toast(error.message, 'error'); }
  });
  $('logoutButton')?.addEventListener('click', async () => {
    if (stopPolling) stopPolling(); stopPolling = null;
    try { await window.MediRouteSync.logout(); } catch {}
    snapshot = null; selectedReferralId = null; showView('homeView'); toast('Signed out of the hospital portal.');
  });

  // Restore an existing session in this tab. No pre-created hospital credentials exist.
  async function boot() {
    await loadDirectory();
    if (window.MediRouteSync?.authenticated && window.MediRouteSync.role === 'hospital') {
      try { snapshot = await window.MediRouteSync.snapshot(); if (snapshot.role === 'hospital') { knownPendingReferralIds = new Set(); rememberPendingReferrals(snapshot, false); renderDashboard(); showView('dashboardView'); showDashboardPage('overview'); startPolling(); return; } }
      catch { /* show sign-in */ }
    }
    showView('homeView');
  }
  boot();
})();

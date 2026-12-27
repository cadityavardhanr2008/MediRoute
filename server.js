'use strict';

// MediRoute live-device field-test server. Single Node.js process; HTTPS is provided by the deployment platform.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'mediroute-data.json');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOCATION_FRESH_MS = 45_000;
const MAX_DISPATCH_KM = 100; // straight line; a request with no closer crew stays in the queue
const MAX_BODY = 1_000_000;
// Only a proxy in front of this server may name the client; anyone can send these headers directly.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// Even if some text slips through unescaped, the browser refuses to run it as code.
const CSP = "default-src 'self'; script-src 'self' https://unpkg.com/leaflet@1.9.4/; style-src 'self' 'unsafe-inline' https://unpkg.com/leaflet@1.9.4/ https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://unpkg.com https://tile.openstreetmap.org https://*.tile.openstreetmap.fr https://services.arcgisonline.com; connect-src 'self' https://nominatim.openstreetmap.org https://router.project-osrm.org; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const sessions = new Map();
const rateBuckets = new Map();
let writeQueue = Promise.resolve();

const PUBLIC_FILES = /^(?:index\.html|gateway\.css|shared-sync\.js|logo\.svg|icons\.svg|icon\.png|(?:patient|ambulance|hospital)\/.+)$/;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function emptyData() {
  return { schemaVersion: 4, patients: [], crews: [], hospitals: [], emergencies: [], hospitalReferrals: [], hospitalAdmissions: [] };
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify(emptyData(), null, 2), { mode: 0o600 });
try { fs.chmodSync(DATA_DIR, 0o700); fs.chmodSync(DATA_FILE, 0o600); } catch { /* deployment filesystem may ignore POSIX modes */ }
// Normalize existing data without creating demo accounts or pre-seeded hospitals.
try {
  const bootData = normaliseData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  fs.writeFileSync(DATA_FILE, JSON.stringify(bootData, null, 2), { encoding: 'utf8', mode: 0o600 });
} catch (error) {
  console.error('MediRoute database could not be initialised:', error.message);
  throw error;
}

function iso() { return new Date().toISOString(); }
function id(prefix) { return prefix + '-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase(); }
function str(v, max = 500) { return String(v ?? '').trim().slice(0, max); }
function rateLimitStatus(req, bucket, maximum, windowMs, consume = true) {
  const direct = req.socket?.remoteAddress || 'unknown';
  // The Cloudflare tunnel in the README connects from this same machine.
  const proxied = TRUST_PROXY || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct);
  const forwarded = proxied ? String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return limitKey(`${bucket}:${(forwarded || direct).slice(0, 100)}`, maximum, windowMs, consume);
}
function limitKey(key, maximum, windowMs, consume = true) {
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter(timestamp => now - timestamp < windowMs);
  if (recent.length >= maximum) {
    rateBuckets.set(key, recent);
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)) };
  }
  if (consume) recent.push(now);
  rateBuckets.set(key, recent);
  if (rateBuckets.size > 5000) {
    for (const [storedKey, timestamps] of rateBuckets) {
      if (!timestamps.length || now - timestamps[timestamps.length - 1] >= windowMs) rateBuckets.delete(storedKey);
      if (rateBuckets.size <= 4000) break;
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}
function allowRateLimit(req, bucket, maximum, windowMs) {
  return rateLimitStatus(req, bucket, maximum, windowMs).allowed;
}
// Guesses against one account are counted whatever address they come from. The attempt is counted
// before the password is checked, so many at once cannot slip past. A correct sign-in clears it.
async function signIn(role, body) {
  const identifier = str(body.identifier, 180).toLowerCase();
  const user = indexes.get(readData()).logins[role].get(identifier);
  const key = `account:${role}:${user?.id || identifier}`;
  if (!limitKey(key, 20, 10 * 60 * 1000).allowed) return { locked: true };
  if (!user || !(await verifyPassword(body.password, user))) return {};
  rateBuckets.delete(key);
  return { user };
}
function sendHospitalRegistrationRateLimit(res, limit) {
  const retryAfterSeconds = Math.max(1, Number(limit.retryAfterSeconds) || 1);
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return send(res, 429, {
    error: `Hospital registration has reached its temporary limit. Please try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    retryAfterSeconds
  });
}
function validPoint(p) {
  const lat = Number(p?.lat), lng = Number(p?.lng ?? p?.lon);
  // (0, 0) is rejected as a common uninitialised-GPS sentinel in this India-first field test.
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}
function cleanPoint(p) {
  if (!validPoint(p)) return null;
  const rawAccuracy = p.accuracy;
  const accuracy = rawAccuracy === null || rawAccuracy === undefined || rawAccuracy === '' ? null : Number(rawAccuracy);
  const observedAt = p.at && Number.isFinite(Date.parse(p.at)) ? new Date(p.at).toISOString() : iso();
  return { lat: Number(p.lat), lng: Number(p.lng ?? p.lon), accuracy: Number.isFinite(accuracy) ? Math.max(0, accuracy) : null, source: 'device', at: observedAt };
}
function distanceKm(a, b) {
  if (!validPoint(a) || !validPoint(b)) return null;
  const rad = n => n * Math.PI / 180;
  const dLat = rad(Number(b.lat) - Number(a.lat));
  const dLng = rad(Number(b.lng) - Number(a.lng));
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(a.lat))) * Math.cos(rad(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
function hasFreshAccurateCrewFix(crew, maxAgeMs = LOCATION_FRESH_MS, maxAccuracyM = 80) {
  const point = crew?.location;
  if (!validPoint(point) || point.source !== 'device') return false;
  const accuracy = Number(point.accuracy);
  const age = Date.now() - Date.parse(point.at || '');
  return Number.isFinite(accuracy) && accuracy > 0 && accuracy <= maxAccuracyM &&
    Number.isFinite(age) && age >= 0 && age <= maxAgeMs;
}
function normaliseData(data) {
  data.schemaVersion = 4;
  data.patients ||= []; data.crews ||= []; data.hospitals ||= [];
  data.emergencies ||= []; data.hospitalReferrals ||= []; data.hospitalAdmissions ||= [];
  // Empty hospital arrays are intentional: every connected hospital must register itself.
  for (const emergency of data.emergencies) emergency.declinedHospitalIds ||= [];
  // Migration from v1.0.1: make sure every old emergency can carry a handover state.
  for (const emergency of data.emergencies) {
    emergency.handover ||= { crewConfirmed: false, hospitalConfirmed: false };
  }
  return data;
}
function loadData() {
  return normaliseData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
}
// Read-only view shared by every request until the file changes. Changes go through mutate(), which loads its own copy.
let cached = { stamp: '', data: null };
const indexes = new WeakMap();
function readData() {
  const { ino, size, mtimeMs } = fs.statSync(DATA_FILE);
  const stamp = `${ino}:${size}:${mtimeMs}`;
  if (cached.stamp !== stamp) {
    const data = loadData();
    indexes.set(data, buildIndex(data));
    cached = { stamp, data };
  }
  return cached.data;
}
function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const value = key(row);
    if (groups.has(value)) groups.get(value).push(row); else groups.set(value, [row]);
  }
  return groups;
}
function firstBy(rows, keys) {
  const found = new Map();
  for (const row of rows) for (const key of keys(row)) {
    const value = String(key || '').toLowerCase();
    if (value && !found.has(value)) found.set(value, row);
  }
  return found;
}
function buildIndex(data) {
  const newest = (rows, date) => [...rows].sort((a, b) => String(date(b)).localeCompare(String(date(a))));
  const emergencies = newest(data.emergencies, e => e.createdAt);
  const claimed = data.hospitals.filter(h => h.isClaimed);
  const byId = rows => new Map(rows.map(row => [row.id, row]));
  return {
    users: { patient: byId(data.patients), crew: byId(data.crews), hospital: byId(claimed) },
    logins: {
      patient: firstBy(data.patients, p => [p.email, p.id]),
      crew: firstBy(data.crews, c => [c.crewId, c.email]),
      hospital: firstBy(claimed, h => [h.username, h.email])
    },
    emergencyById: byId(emergencies),
    emergenciesByPatient: groupBy(emergencies, e => e.patientId),
    emergenciesByCrew: groupBy(emergencies.filter(e => e.assignment), e => e.assignment.crewId),
    referralsByHospital: groupBy(newest(data.hospitalReferrals, r => r.updatedAt || r.createdAt), r => r.hospitalId),
    admissionsByHospital: groupBy(newest(data.hospitalAdmissions, a => a.admittedAt), a => a.hospitalId)
  };
}
async function writeData(data) {
  normaliseData(data);
  data.updatedAt = iso();
  const tmp = DATA_FILE + '.' + process.pid + '.tmp';
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmp, DATA_FILE);
  try { await fs.promises.chmod(DATA_FILE, 0o600); } catch { /* permissions are platform-specific */ }
}
function mutate(fn) {
  const task = writeQueue.then(async () => {
    const data = loadData();
    const result = await fn(data);
    await writeData(data);
    return result;
  });
  writeQueue = task.catch(() => {});
  return task;
}
function send(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'geolocation=(self)', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '', size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) { reject(new Error('Request body is too large.')); req.destroy(); return; } raw += chunk; });
    req.on('end', () => { if (!raw) return resolve({}); try { resolve(JSON.parse(raw)); } catch { reject(new Error('Request body must be valid JSON.')); } });
    req.on('error', reject);
  });
}
async function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = await scrypt(String(password), salt, 64);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}
async function verifyPassword(password, user) {
  if (!user?.passwordHash || !user?.passwordSalt) return false;
  const actual = await hashPassword(password, user.passwordSalt);
  const a = Buffer.from(actual.hash, 'hex'), b = Buffer.from(user.passwordHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function stripSecrets(user) {
  if (!user) return null;
  const { passwordHash, passwordSalt, ...publicUser } = user;
  return publicUser;
}
// Phone numbers are optional; a number that is given must be one that can be called.
function validPhone(v) {
  const phone = str(v, 60), digits = phone.replace(/\D/g, '').length;
  return !phone || (/^\+?[\d\s().-]+$/.test(phone) && digits >= 7 && digits <= 15);
}
function safeContact(c) {
  return { name: str(c?.name, 120), relationship: str(c?.relationship, 80), phone: str(c?.phone, 40), consented: !!c?.consented };
}
function addEvent(emergency, message, actor = 'system', kind = 'info') {
  emergency.timeline ||= [];
  emergency.timeline.unshift({ id: crypto.randomUUID(), at: iso(), message: str(message, 500), actor: str(actor, 80), kind });
  emergency.timeline = emergency.timeline.slice(0, 100);
}
function emergencyAlertText(emergency, eventName) {
  const p = emergency.pickupLocation || {};
  const a = emergency.assignment || {};
  const v = emergency.ambulanceLocation || a.location;
  const h = emergency.destination || {};
  const link = point => validPoint(point) ? `https://maps.google.com/?q=${Number(point.lat)},${Number(point.lng)}` : 'Not available';
  return [
    'MEDIROUTE · EMERGENCY UPDATE', `Update: ${eventName}`,
    `Patient: ${emergency.patient?.name || 'Patient'}`, `Request: ${emergency.id}`,
    `Emergency: ${emergency.details?.type || 'Medical emergency'}`,
    `Pickup: ${p.address || 'Not available'}`, `Pickup map: ${link(p.coords)}`,
    `Ambulance: ${a.unit || 'Not assigned'} · ${a.crewName || 'Crew pending'}`,
    `Ambulance position: ${validPoint(v) ? `${v.lat}, ${v.lng}` : 'Not available'}`,
    `Vehicle map: ${link(v)}`, `Status: ${emergency.status}`,
    `Hospital: ${h.hospitalName || h.name || 'Not selected'}`,
    `Hospital address: ${h.address || 'Not selected'}`, `Hospital map: ${link(h.coords)}`,
    `Updated: ${iso()}`,
    'This is an automated field-test record. No external message was sent; contact local emergency services for real assistance.'
  ].join('\n');
}
function addContactAlert(emergency, eventName) {
  const recipients = (emergency.contactRecipients || []).filter(c => c.consented && c.name && c.phone);
  if (!recipients.length) return;
  emergency.contactAlerts ||= [];
  emergency.contactAlerts.unshift({
    id: crypto.randomUUID(), event: eventName, at: iso(),
    recipients: recipients.map(c => ({ name: c.name, relationship: c.relationship, phone: c.phone })),
    message: emergencyAlertText(emergency, eventName),
    deliveryStatus: 'preview_only',
    deliveryNote: 'No SMS/WhatsApp provider is connected. This message is stored as a local preview and has not been sent.'
  });
  emergency.contactAlerts = emergency.contactAlerts.slice(0, 30);
}
function eligibleCrew(c) {
  if (c.status !== 'available' || c.online !== true || c.activeEmergencyId || !validPoint(c.location)) return false;
  if (c.location.source !== 'device' || !Number.isFinite(Number(c.location.accuracy)) || Number(c.location.accuracy) <= 0 || Number(c.location.accuracy) > 500) return false;
  // A recent GPS point alone is insufficient: a crew browser may have closed
  // after publishing it. Require a fresh heartbeat as well as a fresh fix.
  const now = Date.now();
  const locationAge = now - new Date(c.location.at || c.lastLocationAt || 0).getTime();
  const heartbeatAge = now - new Date(c.lastSeenAt || 0).getTime();
  return Number.isFinite(locationAge) && locationAge >= 0 && locationAge <= LOCATION_FRESH_MS &&
    Number.isFinite(heartbeatAge) && heartbeatAge >= 0 && heartbeatAge <= LOCATION_FRESH_MS;
}
function assignNearest(data, emergency, crews = data.crews) {
  if (!emergency || emergency.status !== 'searching' || emergency.assignment) return emergency;
  if (!validPoint(emergency.pickupLocation?.coords)) return emergency;
  const candidates = crews.filter(eligibleCrew).map(crew => ({ crew, km: distanceKm(emergency.pickupLocation.coords, crew.location) })).filter(x => Number.isFinite(x.km) && x.km <= MAX_DISPATCH_KM);
  candidates.sort((a, b) => a.km - b.km || String(a.crew.crewId).localeCompare(String(b.crew.crewId)));
  if (!candidates.length) return emergency;
  const chosen = candidates[0], crew = chosen.crew, now = iso();
  // A straight-line proximity check is dispatch triage only. The crew browser
  // calculates the actual drivable road route and publishes its OSRM estimate.
  const etaMinutes = null;
  emergency.status = 'assigned';
  emergency.assignment = {
    crewId: crew.crewId, crewName: crew.name, unit: crew.unit,
    phone: crew.phone || '', role: crew.role || 'Ambulance personnel',
    assignedAt: now, distanceKm: Number(chosen.km.toFixed(2)), etaMinutes,
    location: { ...crew.location }
  };
  emergency.ambulanceLocation = { ...crew.location };
  emergency.route = { distanceKm: null, etaMinutes: null, updatedAt: now, source: 'awaiting ambulance road-route calculation' };
  emergency.updatedAt = now;
  crew.status = 'busy'; crew.activeEmergencyId = emergency.id; crew.lastSeenAt = now;
  addEvent(emergency, `Nearest available ambulance ${crew.unit} assigned from ${Number(chosen.km.toFixed(2))} km away.`, 'dispatch', 'success');
  addContactAlert(emergency, 'Ambulance assigned');
  return emergency;
}
function dispatchWaiting(data) {
  const waiting = data.emergencies.filter(e => e.status === 'searching' && !e.assignment).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!waiting.length) return;
  const free = data.crews.filter(eligibleCrew);
  waiting.forEach(e => assignNearest(data, e, free));
}
function publicEmergency(e) {
  return JSON.parse(JSON.stringify(e));
}
function emergencyForCrew(e) {
  const copy = publicEmergency(e);
  // Crew members need the assigned patient's care details, not the patient's
  // separately-consented family contact list or contact-alert message history.
  delete copy.contactRecipients;
  delete copy.contactAlerts;
  if (copy.patient) {
    copy.patient = { id: copy.patient.id, name: copy.patient.name, phone: copy.patient.phone || '', blood: copy.patient.blood || '' };
  }
  return copy;
}
function createSession(role, userId) {
  if (sessions.size > 2000) { const now = Date.now(); for (const [key, value] of sessions) if (value.expiresAt < now) sessions.delete(key); }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { role, userId, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}
function requireSession(req, role) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const s = sessions.get(token);
  if (!s || s.expiresAt < Date.now() || (role && s.role !== role)) return null;
  s.expiresAt = Date.now() + SESSION_TTL_MS;
  return { ...s, token };
}
function getUser(data, session) {
  if (!session) return null;
  const index = indexes.get(data);
  if (index) return index.users[session.role]?.get(session.userId) || null;
  return session.role === 'patient' ? data.patients.find(p => p.id === session.userId) :
    session.role === 'crew' ? data.crews.find(c => c.id === session.userId) :
    session.role === 'hospital' ? data.hospitals.find(h => h.id === session.userId && h.isClaimed) : null;
}
function hospitalPublic(h) {
  if (!h) return null;
  const { passwordHash, passwordSalt, username, directoryOnly, accountKind, ...safe } = h;
  const age = h.resourcesUpdatedAt ? Date.now() - Date.parse(h.resourcesUpdatedAt) : null;
  const resourcesFresh = !!h.isClaimed && Number.isFinite(age) && age >= 0 && age <= 24 * 60 * 60 * 1000 && !!h.resources;
  const locationValid = validPoint(h);
  return {
    ...safe,
    hasAccount: !!h.isClaimed,
    location: locationValid ? { lat: Number(h.lat), lng: Number(h.lng) } : null,
    resourcesFresh,
    resourceFreshness: Number.isFinite(age) ? Math.max(0, age) : null,
    canReceiveReferrals: !!h.isClaimed && h.operationalStatus !== 'not_accepting' && resourcesFresh && locationValid
  };
}
function hospitalDirectoryRecord(h, includeResources = false) {
  const p = hospitalPublic(h);
  if (!p) return null;
  const record = {
    id: p.id, hospitalName: p.hospitalName, name: p.hospitalName, address: p.address,
    city: p.city, district: p.district, state: p.state, pin: p.pin,
    lat: p.location?.lat ?? Number(p.lat), lng: p.location?.lng ?? Number(p.lng),
    directoryOnly: !p.isClaimed, isClaimed: !!p.isClaimed,
    verificationStatus: p.verificationStatus, operationalStatus: p.operationalStatus, directoryReferenceId: p.directoryReferenceId || null,
    canReceiveReferrals: !!p.canReceiveReferrals, locationPrecision: p.locationPrecision || 'approximate',
    directorySource: p.directorySource || '', directoryNote: p.directoryNote || '',
    resourceFreshness: p.resourceFreshness, resourcesUpdatedAt: p.resourcesUpdatedAt || null
  };
  // Public registration/location lookup must not disclose live inventory or
  // internal contact details. Crew accounts receive the extended view only
  // through the authenticated matching endpoint.
  if (includeResources && p.isClaimed) {
    record.phone = p.phone || '';
    record.specialties = p.resources?.specialties || [];
    record.services = p.resources?.services || [];
    record.equipment = p.resources?.equipment || [];
    record.bloodGroups = p.resources?.bloodGroups || [];
    record.resources = p.resources || null;
  }
  return record;
}
function emergencyForHospital(e) {
  return {
    id: e.id, status: e.status, createdAt: e.createdAt, updatedAt: e.updatedAt,
    patient: { name: e.patient?.name || 'Patient', age: e.patientAssessment?.age || '', sex: e.patientAssessment?.sex || '',
      phone: e.patient?.phone || e.details?.contact || '', blood: e.patient?.blood || e.details?.blood || '' },
    details: e.details || {}, patientAssessment: e.patientAssessment || null,
    pickupLocation: e.pickupLocation, assignment: e.assignment ? { crewName: e.assignment.crewName, unit: e.assignment.unit, phone: e.assignment.phone } : null,
    ambulanceLocation: e.ambulanceLocation || null, destination: e.destination || null, route: e.route || null,
    handover: e.handover || { crewConfirmed: false, hospitalConfirmed: false }, timeline: (e.timeline || []).slice(0, 30)
  };
}
function hospitalSnapshot(data, hospital) {
  const index = indexes.get(data);
  const referrals = (index.referralsByHospital.get(hospital.id) || []).map(r => {
      const emergency = index.emergencyById.get(r.emergencyId) || {};
      // A pending card must reflect today's inventory, not only the match made
      // when the crew sent it. This lets staff refresh/review after a resource
      // update or after another referral reserves a bed.
      const liveMatch = r.status === 'pending'
        ? publicResourceMatch(hospital, r.patientAssessment || emergency.patientAssessment || {})
        : r.match;
      return { ...r, match: liveMatch, emergency: emergencyForHospital(emergency) };
    });
  const admissions = index.admissionsByHospital.get(hospital.id) || [];
  return { role: 'hospital', profile: hospitalPublic(hospital), referrals, admissions };
}
function resourceCategoryKey(bedType) {
  const raw = String(bedType || '').toLowerCase();
  if (raw.includes('icu')) return 'icu';
  if (raw.includes('emergency')) return 'emergency';
  if (raw.includes('trauma')) return 'trauma';
  if (raw.includes('isolation')) return 'isolation';
  return 'general';
}
function addEventToHospitalAdmission(admission, message) {
  admission.events ||= [];
  admission.events.unshift({ at: iso(), message: str(message, 300) });
  admission.events = admission.events.slice(0, 20);
}
function completeEmergencyIfReady(data, emergency, referral) {
  if (!emergency.handover?.crewConfirmed || !emergency.handover?.hospitalConfirmed) return false;
  emergency.status = 'completed'; emergency.updatedAt = iso();
  if (referral) { if (referral.status !== 'discharged') referral.status = 'received'; referral.completedAt = iso(); referral.updatedAt = iso(); }
  const crew = data.crews.find(c => c.crewId === emergency.assignment?.crewId);
  if (crew) { crew.status = 'available'; crew.online = true; crew.activeEmergencyId = null; crew.trips = Number(crew.trips || 0) + 1; crew.lastSeenAt = iso(); }
  addEvent(emergency, 'Hospital confirmed receipt and ambulance crew confirmed handover. Journey completed.', 'system', 'success');
  addContactAlert(emergency, 'Patient handover completed');
  dispatchWaiting(data);
  return true;
}
function profileForPatient(p) {
  return { id: p.id, guest: !!p.guest, name: p.name, email: p.email, phone: p.phone || '', blood: p.blood || '', emergencyContact: p.emergencyContact || '', emergencyContacts: (p.emergencyContacts || []).map(safeContact) };
}
function crewPublic(c) {
  return c ? { crewId: c.crewId, name: c.name, unit: c.unit, phone: c.phone || '', email: c.email || '', role: c.role || '', status: c.status, online: !!c.online, activeEmergencyId: c.activeEmergencyId || null, trips: Number(c.trips || 0), location: c.location || null } : null;
}
function snapshotFor(data, session) {
  const user = getUser(data, session);
  if (session.role === 'patient') {
    const emergencies = (indexes.get(data).emergenciesByPatient.get(user.id) || []).map(publicEmergency);
    return { role: 'patient', profile: profileForPatient(user), emergencies };
  }
  if (session.role === 'hospital') return hospitalSnapshot(data, user);
  if (session.role === 'crew') {
    const emergencies = (indexes.get(data).emergenciesByCrew.get(user.crewId) || []).filter(e =>
      (e.status !== 'completed' || Date.now() - new Date(e.updatedAt).getTime() < 5 * 60 * 1000) &&
      (e.status !== 'cancelled' || Date.now() - new Date(e.updatedAt).getTime() < 5 * 60 * 1000)).map(emergencyForCrew);
    return { role: 'crew', profile: Object.assign(crewPublic(user), { activeEmergencyId: user.activeEmergencyId || null, trips: Number(user.trips || 0) }), emergencies };
  }
  return { role: 'unknown', emergencies: [] };
}
function makeEmergency(body, patient) {
  const pickup = body.pickupLocation || body.location || {};
  if (!str(pickup.address, 400) || !validPoint(pickup.coords)) throw new Error('We need a pickup point on the map to find the nearest ambulance. Detect your location or tap the map, then confirm it.');
  const details = body.details || {};
  if (!str(details.type, 120)) throw new Error('Choose an emergency category.');
  const now = iso();
  const contacts = (patient.emergencyContacts || []).map(safeContact).filter(c => c.name && c.phone && c.consented);
  return {
    id: id('MR'), patientId: patient.id, createdAt: now, updatedAt: now,
    patient: profileForPatient(patient),
    pickupLocation: { address: str(pickup.address, 400), coords: cleanPoint(pickup.coords), source: str(pickup.source || 'map-pin', 30) },
    details: { type: str(details.type, 120), description: str(details.description, 1000), contact: str(details.contact || patient.phone, 40), blood: str(details.blood || patient.blood, 20) },
    contactRecipients: contacts,
    status: 'searching', assignment: null, ambulanceLocation: null,
    patientAssessment: null, destination: null,
    route: { distanceKm: null, etaMinutes: null, updatedAt: now, source: 'awaiting ambulance assignment' },
    timeline: [], contactAlerts: []
  };
}


function toCount(value, label, fallback = 0) {
  const n = value === '' || value === null || value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100000) throw new Error(`${label} must be a non-negative whole number.`);
  return n;
}
function cleanList(value, max = 50, maxLen = 100) {
  return Array.isArray(value) ? [...new Set(value.map(x => str(x, maxLen)).filter(Boolean))].slice(0, max) : [];
}
function cleanAssessment(a) {
  if (!a || typeof a !== 'object') return {};
  const clean = {};
  for (const key of ['name', 'age', 'sex', 'pulse', 'bp', 'spo2', 'temp', 'avpu', 'bedType']) if (a[key] != null) clean[key] = str(a[key], 120);
  for (const key of ['symptoms', 'given']) if (a[key] != null) clean[key] = str(a[key], 2000);
  for (const key of ['needs', 'autoAdded']) clean[key] = cleanList(a[key], 40, 100);
  clean.bloodGroups = cleanList(a.bloodGroups, 10, 10);
  clean.minBeds = Math.min(50, Math.max(1, Math.trunc(Number(a.minBeds)) || 1));
  if (a.bloodRequired === true) clean.bloodRequired = true;
  if (a.bloodUnitsRequired != null) clean.bloodUnitsRequired = Math.min(100, Math.max(0, Math.trunc(Number(a.bloodUnitsRequired)) || 0));
  return clean;
}
function cleanRoute(route) {
  const km = route.distanceKm == null ? null : Number(route.distanceKm), minutes = route.etaMinutes == null ? null : Number(route.etaMinutes);
  if ((km !== null && !(km >= 0 && km <= 10000)) || (minutes !== null && !(minutes >= 0 && minutes <= 100000))) throw new Error('Invalid road-route estimate.');
  const geometry = Array.isArray(route.geometry) ? route.geometry.slice(0, 2000).filter(p => Array.isArray(p) && validPoint({ lat: p[0], lng: p[1] })).map(p => [Number(p[0]), Number(p[1])]) : null;
  return { distanceKm: km, etaMinutes: minutes, source: str(route.source || 'road route', 80), updatedAt: iso(), geometry };
}
function makeHospitalResources(body, existing = null) {
  const current = existing?.resources || null;
  const oldCategories = current?.categories || {};
  const totalBeds = toCount(body.totalBeds, 'Total beds', current?.totalBeds ?? 0);
  const availableBeds = toCount(body.availableBeds, 'Available beds', current?.availableBeds ?? 0);
  // On profile updates, occupied/reserved values are server-managed. Never let
  // a browser form overwrite reservations created by concurrent referrals.
  const occupiedBedsInput = toCount(current ? current.occupiedBeds : body.occupiedBeds, 'Occupied beds', current?.occupiedBeds ?? 0);
  const reservedBedsInput = toCount(current ? current.reservedBeds : body.reservedBeds, 'Reserved beds', current?.reservedBeds ?? 0);
  if (availableBeds + occupiedBedsInput + reservedBedsInput > totalBeds) {
    throw new Error('Available, occupied and reserved beds cannot exceed the total bed capacity.');
  }

  const bedDefs = [
    ['icu', 'icuBeds', 'availableIcuBeds', 'occupiedIcuBeds', 'reservedIcuBeds'],
    ['emergency', 'emergencyBeds', 'availableEmergencyBeds', 'occupiedEmergencyBeds', 'reservedEmergencyBeds'],
    ['trauma', 'traumaBeds', 'availableTraumaBeds', 'occupiedTraumaBeds', 'reservedTraumaBeds'],
    ['isolation', 'isolationBeds', 'availableIsolationBeds', 'occupiedIsolationBeds', 'reservedIsolationBeds']
  ];
  const categories = {};
  let subTotal = 0, subAvailable = 0, subOccupied = 0, subReserved = 0;
  for (const [key, totalKey, availableKey, occupiedKey, reservedKey] of bedDefs) {
    const old = oldCategories[key] || { total: 0, available: 0, occupied: 0, reserved: 0 };
    const total = toCount(body[totalKey], `${key} beds`, old.total ?? 0);
    const available = toCount(body[availableKey], `Available ${key} beds`, old.available ?? 0);
    const occupied = toCount(current ? old.occupied : body[occupiedKey], `Occupied ${key} beds`, old.occupied ?? 0);
    const reserved = toCount(current ? old.reserved : body[reservedKey], `Reserved ${key} beds`, old.reserved ?? 0);
    if (available + occupied + reserved > total) throw new Error(`${key} available, occupied and reserved beds cannot exceed its total.`);
    categories[key] = { total, available, occupied, reserved, unavailable: total - available - occupied - reserved };
    subTotal += total; subAvailable += available; subOccupied += occupied; subReserved += reserved;
  }
  if (subTotal > totalBeds) throw new Error('Specialist bed totals cannot exceed the hospital total. General beds are calculated from the remaining capacity.');
  if (subAvailable > availableBeds || subOccupied > occupiedBedsInput || subReserved > reservedBedsInput) {
    throw new Error('Specialist bed availability, occupancy or reservations cannot exceed the corresponding hospital-wide total.');
  }
  const generalTotal = totalBeds - subTotal;
  const generalAvailable = availableBeds - subAvailable;
  const generalOccupied = occupiedBedsInput - subOccupied;
  const generalReserved = reservedBedsInput - subReserved;
  if (generalAvailable + generalOccupied + generalReserved > generalTotal) {
    throw new Error('General bed available, occupied and reserved counts exceed remaining general bed capacity.');
  }
  categories.general = {
    total: generalTotal, available: generalAvailable, occupied: generalOccupied, reserved: generalReserved,
    unavailable: generalTotal - generalAvailable - generalOccupied - generalReserved
  };
  const calculatedTotal = Object.values(categories).reduce((sum, c) => sum + c.total, 0);
  const calculatedAvailable = Object.values(categories).reduce((sum, c) => sum + c.available, 0);
  const calculatedOccupied = Object.values(categories).reduce((sum, c) => sum + c.occupied, 0);
  const calculatedReserved = Object.values(categories).reduce((sum, c) => sum + c.reserved, 0);
  if (calculatedTotal !== totalBeds || calculatedAvailable !== availableBeds || calculatedOccupied !== occupiedBedsInput || calculatedReserved !== reservedBedsInput) {
    throw new Error('Hospital-wide and category bed counts are inconsistent.');
  }

  // Keep allocations for resources currently reserved or in use even if an
  // administrator accidentally unticks the corresponding inventory checkbox.
  const oldEquipment = new Map((current?.equipment || []).map(x => [String(x.name).toLowerCase(), x]));
  const requestedEquipment = cleanList(body.equipment, 40, 100);
  const retainedEquipment = (current?.equipment || []).filter(x => Number(x.reserved || 0) > 0 || Number(x.inUse || 0) > 0).map(x => x.name);
  const equipmentNames = [...new Map([...requestedEquipment, ...retainedEquipment].map(x => [x.toLowerCase(), x])).values()];
  const equipment = equipmentNames.map(name => {
    const old = oldEquipment.get(name.toLowerCase()) || {};
    const total = toCount(body[`equipmentQty_${name}`], `${name} quantity`, old.total ?? 0);
    const reserved = Number(old.reserved || 0), inUse = Number(old.inUse || 0);
    if (requestedEquipment.some(item => item.toLowerCase() === name.toLowerCase()) && total < 1) throw new Error(`Enter at least one unit for selected equipment: ${name}.`);
    if (total < reserved + inUse) throw new Error(`Cannot reduce ${name} inventory below the quantity reserved or in use.`);
    const operationalValue = body[`equipmentOperational_${name}`];
    const operational = operationalValue === undefined ? old.operational !== false : !['false', '0', 'off', 'no'].includes(String(operationalValue).toLowerCase());
    return { name, total, reserved, inUse, available: total - reserved - inUse, operational };
  });

  const oldBlood = new Map((current?.bloodGroups || []).map(x => [x.group, x]));
  const requestedBlood = cleanList(body.bloodGroups, 10, 10);
  const retainedBlood = (current?.bloodGroups || []).filter(x => Number(x.reserved || 0) > 0).map(x => x.group);
  const bloodNames = [...new Set([...requestedBlood, ...retainedBlood])];
  const bloodGroups = bloodNames.map(group => {
    const old = oldBlood.get(group) || {};
    const units = toCount(body[`bloodUnits_${group}`], `${group} blood units`, old.units ?? 0);
    const reserved = Number(old.reserved || 0);
    if (requestedBlood.includes(group) && units < 1) throw new Error(`Enter at least one available unit for selected blood group ${group}.`);
    if (units < reserved) throw new Error(`Cannot reduce ${group} blood units below existing reservations.`);
    return { group, units, reserved, available: units - reserved };
  });

  return {
    totalBeds: calculatedTotal, availableBeds: calculatedAvailable, occupiedBeds: calculatedOccupied, reservedBeds: calculatedReserved,
    categories, equipment, bloodGroups, specialties: cleanList(body.specialties, 40, 100),
    services: cleanList(body.services, 40, 100), doctorDetails: str(body.doctorDetails, 3000),
    otherEquipment: str(body.otherEquipment, 1000), rareBloodGroups: str(body.rareBloodGroups, 300)
  };
}
function hospitalProfileFromBody(body, existing = null) {
  const hospitalName = str(body.hospitalName || existing?.hospitalName, 180);
  const contactName = str(body.contactName || existing?.contactName, 120);
  const phone = str(body.phone || existing?.phone, 40);
  const email = str(body.email || existing?.email, 180).toLowerCase();
  const address = str(body.address || existing?.address, 400);
  const city = str(body.city || existing?.city, 100);
  const state = str(body.state || existing?.state || 'Telangana', 100);
  const pin = str(body.pin || existing?.pin, 12);
  const lat = Number(body.latitude ?? body.lat ?? existing?.lat);
  const lng = Number(body.longitude ?? body.lng ?? existing?.lng);
  if (hospitalName.length < 2 || contactName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\+?[\d\s()-]{8,20}$/.test(phone)) throw new Error('Enter a hospital name, contact person, valid email and valid phone number.');
  if (!address || !city || !state || !/^\d{5,10}$/.test(pin)) throw new Error('Enter the full hospital address, city, state and valid PIN code.');
  if (!validPoint({ lat, lng })) throw new Error('A valid hospital map location is required. Search the address, use your device location, or select the map.');
  if (str(body.locationSource, 30) === 'directory-reference') throw new Error('The directory location is approximate. Confirm the exact hospital entrance using the map, address search, or device location.');
  return {
    hospitalName, license: str(body.license, 120), contactName, designation: str(body.designation, 100),
    phone, email, emergencyPhone: str(body.emergencyPhone, 40), address, city, district: str(body.district || city, 100), state, pin,
    lat, lng, locationSource: str(body.locationSource || existing?.locationSource || 'map-pin', 30)
  };
}
function normaliseResourceName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
}
function equipmentAliases(value) {
  const key = normaliseResourceName(value);
  const groups = [
    ['oxygen', 'oxygensupport', 'oxygenunit'], ['ventilator'], ['defibrillator'],
    ['ecg', 'ecgmachine'], ['suction', 'suctionmachine'], ['infusion', 'infusionpump'],
    ['patientmonitor', 'monitor']
  ];
  return groups.find(group => group.some(alias => key.includes(alias) || alias.includes(key))) || [key];
}
function findEquipment(resources, need) {
  const aliases = equipmentAliases(need);
  return (resources.equipment || []).find(item => aliases.some(alias => {
    const candidate = normaliseResourceName(item.name);
    return candidate && (candidate.includes(alias) || alias.includes(candidate));
  }));
}
const NEED_MAP = [
  { pattern: /cardiac|cardiology/i, kind: 'specialty', names: ['Cardiology'], label: 'Cardiology' },
  { pattern: /neurolog/i, kind: 'specialty', names: ['Neurology'], label: 'Neurology' },
  { pattern: /orthop|trauma/i, kind: 'specialty', names: ['Orthopedics', 'Trauma Care'], label: 'Orthopedics / Trauma Care' },
  { pattern: /pediatric|paediatric/i, kind: 'specialty', names: ['Pediatrics'], label: 'Pediatrics' },
  { pattern: /general medicine|physician/i, kind: 'specialty', names: ['General Medicine'], label: 'General Medicine' },
  { pattern: /surgery|surgeon/i, kind: 'specialty', names: ['Surgery'], label: 'Surgery' },
  { pattern: /matern|obstetric|gynaec|gynec/i, kind: 'specialty', names: ['Maternity', 'Obstetrics & Gynaecology'], label: 'Maternity / Obstetrics & Gynaecology' },
  { pattern: /burn/i, kind: 'service', names: ['Burns Care', 'Burns Unit'], label: 'Burns Care' },
  { pattern: /emergency|casualty/i, kind: 'service', names: ['Emergency Department', '24/7 Emergency'], label: 'Emergency Department' },
  { pattern: /24\s*\/\s*7|24.?hour|round.?the.?clock/i, kind: 'service', names: ['24/7 Emergency', 'Emergency Department'], label: '24/7 Emergency' }
];
function publicResourceMatch(hospital, assessment = {}) {
  const resources = hospital.resources || {};
  const requiredBeds = Math.max(1, Math.min(50, Number(assessment.minBeds) || 1));
  // The crew app adds an "ICU bed" need from critical vitals even when no bed type was chosen.
  const category = resourceCategoryKey(assessment.bedType || cleanList(assessment.needs, 40, 100).find(x => /icu bed/i.test(x)));
  const bed = resources.categories?.[category];
  const requirements = [];
  const missing = [];
  const addRequirement = (key, label, available, missingMessage) => {
    const matched = Boolean(available);
    requirements.push({ key, label, matched });
    if (!matched) missing.push(missingMessage || `${label} (not currently reported available)`);
  };

  const bedAvailable = !!bed && Number(bed.available || 0) >= requiredBeds;
  addRequirement(`bed:${category}`, `${category.toUpperCase()} bed (${requiredBeds})`, bedAvailable,
    `${category} bed (${requiredBeds} required)`);

  const needs = cleanList(assessment.needs, 40, 100);
  const requiredEquipment = [...new Map(needs
    .filter(x => /ventilator|defibrillator|oxygen|ecg|suction|infusion|patient monitor|glucometer/i.test(x))
    .map(x => [normaliseResourceName(x), x])).values()];
  for (const item of requiredEquipment) {
    const candidate = findEquipment(resources, item);
    const available = !!candidate && Number(candidate.available || 0) >= 1 && candidate.operational !== false;
    addRequirement(`equipment:${normaliseResourceName(item)}`, item, available, `${item} (not currently reported available)`);
  }

  const requiredSpecialties = [], requiredServices = [];
  const requirementGroups = new Map();
  for (const need of needs) {
    const mapped = NEED_MAP.find(item => item.pattern.test(need));
    if (!mapped) continue;
    const target = mapped.kind === 'specialty' ? requiredSpecialties : requiredServices;
    for (const name of mapped.names) if (!target.includes(name)) target.push(name);
    requirementGroups.set(`${mapped.kind}:${mapped.label}`, mapped);
  }
  const contains = (values, target) => (values || []).some(value => {
    const a = normaliseResourceName(value), b = normaliseResourceName(target);
    return a && b && (a.includes(b) || b.includes(a));
  });
  for (const [key, group] of requirementGroups) {
    const offered = group.kind === 'specialty' ? resources.specialties : resources.services;
    // Names inside one requirement group are alternatives (e.g. Orthopedics
    // OR Trauma Care), so the group counts as one compatibility requirement.
    const available = group.names.some(name => contains(offered, name));
    addRequirement(`${group.kind}:${group.label.toLowerCase()}`, group.label, available,
      `${group.label} ${group.kind} (not listed)`);
  }

  const blood = cleanList(assessment.bloodGroups, 10, 10).filter(x => x !== 'Unknown');
  const bloodRequired = assessment.bloodRequired === true || Number(assessment.bloodUnitsRequired || 0) > 0 || blood.length > 0 || needs.some(x => /blood\s*bank/i.test(x));
  const bloodUnitsRequired = Math.max(1, Number(assessment.bloodUnitsRequired) || 1);
  let bloodAvailable = !bloodRequired;
  if (bloodRequired && blood.length) {
    bloodAvailable = (resources.bloodGroups || []).some(x => blood.includes(x.group) && Number(x.available || 0) >= bloodUnitsRequired);
    addRequirement(`blood:${blood.join('|')}`, `Requested blood (${blood.join(', ')})`, bloodAvailable,
      'requested blood group (no reported units available)');
  }

  const matchedCount = requirements.filter(item => item.matched).length;
  const totalRequirements = requirements.length;
  const score = totalRequirements ? matchedCount / totalRequirements : 0;
  return {
    requiredBeds, bedCategory: category, bedAvailable, missing, match: missing.length === 0,
    matchedCount, totalRequirements, score, requirements,
    requiredEquipment, requiredSpecialties, requiredServices, bloodRequired, bloodGroups: blood,
    bloodUnitsRequired, bloodAvailable
  };
}
function reserveHospitalResources(hospital, assessment) {
  const match = publicResourceMatch(hospital, assessment);
  // A bed in the requested category remains a hard operational requirement.
  // Other unmatched capabilities are shown to hospital staff and can be
  // accepted only after an explicit human acknowledgement in the portal.
  if (!match.bedAvailable) throw new Error(`The requested ${match.bedCategory} bed capacity is not currently available. The hospital cannot accept this referral until bed capacity is available.`);
  const bed = hospital.resources.categories[match.bedCategory];
  bed.available -= match.requiredBeds; bed.reserved += match.requiredBeds;
  hospital.resources.availableBeds -= match.requiredBeds; hospital.resources.reservedBeds += match.requiredBeds;
  const equipmentReserved = [];
  for (const need of match.requiredEquipment) {
    const item = findEquipment(hospital.resources, need);
    if (item && Number(item.available || 0) >= 1 && item.operational !== false) {
      if (!equipmentReserved.includes(item.name)) { item.available -= 1; item.reserved += 1; equipmentReserved.push(item.name); }
    }
  }
  const bloodReserved = [];
  if (match.bloodRequired && match.bloodGroups.length) {
    const group = hospital.resources.bloodGroups.find(x => match.bloodGroups.includes(x.group) && x.available >= match.bloodUnitsRequired);
    if (group) {
      group.available -= match.bloodUnitsRequired; group.reserved += match.bloodUnitsRequired;
      bloodReserved.push({ group: group.group, units: match.bloodUnitsRequired });
    }
  }
  const unmetRequirements = match.requirements.filter(item => !item.matched).map(item => item.label);
  hospital.resourcesUpdatedAt = iso();
  return {
    bedCategory: match.bedCategory, beds: match.requiredBeds, equipment: equipmentReserved, blood: bloodReserved,
    bloodUsed: [], unmetRequirements, acceptedWithGaps: unmetRequirements.length > 0,
    matchScore: match.score, matchedCount: match.matchedCount, totalRequirements: match.totalRequirements
  };
}

function releaseHospitalReservation(hospital, referral, convertToOccupied = false, bloodUsedInput = {}) {
  if (!hospital || !referral?.resourceReservation) return;
  const reservation = referral.resourceReservation;
  if (reservation.releasedAt || reservation.convertedAt) return;
  const bed = hospital.resources?.categories?.[reservation.bedCategory];
  if (bed) {
    bed.reserved = Math.max(0, bed.reserved - reservation.beds);
    if (convertToOccupied) bed.occupied += reservation.beds;
    else bed.available += reservation.beds;
  }
  hospital.resources.reservedBeds = Math.max(0, Number(hospital.resources.reservedBeds || 0) - reservation.beds);
  if (convertToOccupied) hospital.resources.occupiedBeds = Number(hospital.resources.occupiedBeds || 0) + reservation.beds;
  else hospital.resources.availableBeds = Number(hospital.resources.availableBeds || 0) + reservation.beds;
  for (const name of reservation.equipment || []) {
    const item = hospital.resources.equipment.find(x => x.name === name);
    if (!item) continue;
    item.reserved = Math.max(0, Number(item.reserved || 0) - 1);
    if (convertToOccupied) item.inUse = Number(item.inUse || 0) + 1;
    else item.available = Number(item.available || 0) + 1;
  }
  const bloodUsed = [];
  for (const blood of reservation.blood || []) {
    const item = hospital.resources.bloodGroups.find(x => x.group === blood.group);
    if (!item) continue;
    const used = Math.max(0, Math.min(blood.units, Number(bloodUsedInput?.[blood.group]) || 0));
    item.reserved = Math.max(0, item.reserved - blood.units);
    item.units = Math.max(0, item.units - used);
    item.available = Math.max(0, item.units - item.reserved);
    if (used) bloodUsed.push({ group: blood.group, units: used });
  }
  reservation.bloodUsed = bloodUsed;
  reservation.convertedAt = convertToOccupied ? iso() : null;
  reservation.releasedAt = convertToOccupied ? null : iso();
  hospital.resourcesUpdatedAt = iso();
}
function releaseHospitalUse(hospital, referral) {
  if (!hospital || !referral?.resourceReservation || referral.resourceReservation.dischargedAt || !referral.resourceReservation.convertedAt) return;
  const reservation = referral.resourceReservation;
  const bed = hospital.resources?.categories?.[reservation.bedCategory];
  if (bed) { bed.occupied = Math.max(0, bed.occupied - reservation.beds); bed.available += reservation.beds; }
  hospital.resources.occupiedBeds = Math.max(0, Number(hospital.resources.occupiedBeds || 0) - reservation.beds);
  hospital.resources.availableBeds = Number(hospital.resources.availableBeds || 0) + reservation.beds;
  for (const name of reservation.equipment || []) {
    const item = hospital.resources.equipment.find(x => x.name === name);
    if (item) { item.inUse = Math.max(0, Number(item.inUse || 0) - 1); item.available += 1; }
  }
  // Blood units recorded as used are consumed at patient receipt and never
  // returned on discharge. Unused reserved units were released at receipt.
  reservation.dischargedAt = iso(); hospital.resourcesUpdatedAt = iso();
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent).slice(1);
  const method = req.method;
  if (method === 'GET' && parts[0] === 'health') return send(res, 200, { ok: true, name: 'MediRoute', timestamp: iso(), schemaVersion: 4 });
  if (method === 'GET' && parts[0] === 'hospitals' && parts[1] === 'directory') {
    const data = readData();
    return send(res, 200, { hospitals: data.hospitals.map(h => hospitalDirectoryRecord(h)).sort((a, b) => a.city.localeCompare(b.city) || a.hospitalName.localeCompare(b.hospitalName)) });
  }

  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'hospital' && parts[2] === 'register') {
    const body = await readBody(req);
    const username = str(body.username, 180).toLowerCase();
    const password = String(body.password || '');
    if (!/^[a-z0-9._@+-]{3,180}$/.test(username) || password.length < 8 || password.length > 128) return send(res, 400, { error: 'Create a valid hospital username/email and password with at least 8 characters.' });
    const profile = hospitalProfileFromBody(body);
    const resources = makeHospitalResources(body.resources || body);
    // Preflight without consuming a slot. The slot is recorded only after a
    // new account passes validation and uniqueness checks inside the serialized
    // write, so incomplete forms and duplicate submissions cannot lock out a
    // hospital during legitimate setup/testing. Successful registrations are
    // capped at 15 per client IP per hour.
    const registrationLimit = rateLimitStatus(req, 'hospital-register', 15, 60 * 60 * 1000, false);
    if (!registrationLimit.allowed) return sendHospitalRegistrationRateLimit(res, registrationLimit);
    const pass = await hashPassword(password);
    const result = await mutate(data => {
      if (data.hospitals.some(h => h.isClaimed && (String(h.username || '').toLowerCase() === username || String(h.email || '').toLowerCase() === username || String(h.email || '').toLowerCase() === profile.email))) return { conflict: true };
      let directoryReference = null;
      if (body.directoryHospitalId) {
        directoryReference = data.hospitals.find(h => h.id === str(body.directoryHospitalId, 120) && h.directoryOnly && !h.isClaimed);
        if (!directoryReference) return { referenceMissing: true };
      }
      const duplicate = data.hospitals.find(h => h.isClaimed && (
        String(h.username || '').toLowerCase() === username ||
        String(h.email || '').toLowerCase() === profile.email ||
        (h.hospitalName.toLowerCase() === profile.hospitalName.toLowerCase() && h.address.toLowerCase() === profile.address.toLowerCase())
      ));
      if (duplicate) return { conflict: true };
      // Recheck and consume within the serialized data mutation so concurrent
      // registrations cannot exceed the allowance.
      const committedLimit = rateLimitStatus(req, 'hospital-register', 15, 60 * 60 * 1000, true);
      if (!committedLimit.allowed) return { rateLimited: true, retryAfterSeconds: committedLimit.retryAfterSeconds };

      // A directory location is only an address/map starting point. It does not
      // establish ownership, affiliation, or permission to represent that facility.
      const hospital = {
        id: id('HSP'), createdAt: iso(), directoryOnly: false, isClaimed: true,
        directoryReferenceId: directoryReference?.id || null,
        directoryReferenceName: directoryReference?.hospitalName || null,
        accountKind: 'hospital'
      };
      Object.assign(hospital, profile, {
        username, passwordSalt: pass.salt, passwordHash: pass.hash, resources,
        directoryOnly: false, isClaimed: true, verificationStatus: 'self_reported',
        operationalStatus: 'accepting',
        resourcesUpdatedAt: iso(), updatedAt: iso(), claimedAt: iso()
      });
      data.hospitals.push(hospital);
      return hospital;
    });
    if (result?.conflict) return send(res, 409, { error: 'That hospital username or email is already registered.' });
    if (result?.referenceMissing) return send(res, 404, { error: 'The selected public hospital location reference is no longer available. Refresh the directory or enter the location manually.' });
    if (result?.rateLimited) return sendHospitalRegistrationRateLimit(res, result);
    const token = createSession('hospital', result.id);
    return send(res, 201, { token, profile: hospitalPublic(result) });
  }
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'hospital' && parts[2] === 'login') {
    if (!allowRateLimit(req, 'hospital-login', 12, 10 * 60 * 1000)) return send(res, 429, { error: 'Too many sign-in attempts. Wait before trying again.' });
    const { user: hospital, locked } = await signIn('hospital', await readBody(req));
    if (locked) return send(res, 429, { error: 'Too many wrong passwords for this account. Wait 10 minutes, then try again.' });
    if (!hospital) return send(res, 401, { error: 'Invalid hospital username/email or password.' });
    const token = createSession('hospital', hospital.id);
    return send(res, 200, { token, profile: hospitalPublic(hospital) });
  }

  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'patient' && parts[2] === 'register') {
    if (!allowRateLimit(req, 'patient-register', 8, 60 * 60 * 1000)) return send(res, 429, { error: 'Too many registration attempts. Please try again later.' });
    const body = await readBody(req);
    const name = str(body.name, 120), email = str(body.email, 180).toLowerCase(), password = String(body.password || '');
    if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 128) return send(res, 400, { error: 'Enter a valid name, email and password (at least 8 characters).' });
    if (!validPhone(body.phone)) return send(res, 400, { error: 'Enter a valid phone number (7 to 15 digits).' });
    const pass = await hashPassword(password);
    const result = await mutate(data => {
      if (data.patients.some(p => p.email === email)) return { conflict: true };
      const p = { id: id('MRP'), name, email, phone: str(body.phone, 40), blood: str(body.blood, 20), emergencyContact: '', emergencyContacts: [], passwordSalt: pass.salt, passwordHash: pass.hash, createdAt: iso() };
      data.patients.push(p); return p;
    });
    if (result.conflict) return send(res, 409, { error: 'An account with this email already exists. Please sign in.' });
    const token = createSession('patient', result.id);
    return send(res, 201, { token, profile: profileForPatient(result) });
  }
  // Emergency request without an account: a patient record with a phone number and no password, so nobody can sign in to it later.
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'patient' && parts[2] === 'guest') {
    const phone = str((await readBody(req)).phone, 40);
    if (!phone || !validPhone(phone)) return send(res, 400, { error: 'Enter a mobile number the crew can call (7 to 15 digits).' });
    if (!allowRateLimit(req, 'patient-guest', 15, 60 * 60 * 1000)) return send(res, 429, { error: 'Too many requests from this network. Call your local emergency services now.' });
    const guest = await mutate(data => {
      const p = { id: id('MRG'), guest: true, name: 'Guest patient', email: '', phone, blood: '', emergencyContact: '', emergencyContacts: [], createdAt: iso() };
      data.patients.push(p); return p;
    });
    return send(res, 201, { token: createSession('patient', guest.id), profile: profileForPatient(guest) });
  }
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'patient' && parts[2] === 'login') {
    if (!allowRateLimit(req, 'patient-login', 12, 10 * 60 * 1000)) return send(res, 429, { error: 'Too many sign-in attempts. Wait before trying again.' });
    const { user: patient, locked } = await signIn('patient', await readBody(req));
    if (locked) return send(res, 429, { error: 'Too many wrong passwords for this account. Wait 10 minutes, then try again.' });
    if (!patient) return send(res, 401, { error: 'Invalid patient email/ID or password.' });
    const token = createSession('patient', patient.id);
    return send(res, 200, { token, profile: profileForPatient(patient) });
  }
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'crew' && parts[2] === 'register') {
    if (!allowRateLimit(req, 'crew-register', 8, 60 * 60 * 1000)) return send(res, 429, { error: 'Too many registration attempts. Please try again later.' });
    const body = await readBody(req);
    const name = str(body.name, 120), crewId = str(body.crewId, 80), unit = str(body.unit, 80), email = str(body.email, 180).toLowerCase(), phone = str(body.phone, 40), password = String(body.password || '');
    if (name.length < 2 || crewId.length < 2 || unit.length < 3 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 128) return send(res, 400, { error: 'Complete name, crew ID, ambulance unit and password (at least 8 characters).' });
    if (phone && !/^\+?[\d\s()-]{7,20}$/.test(phone)) return send(res, 400, { error: 'Enter a valid crew mobile number.' });
    const pass = await hashPassword(password);
    const result = await mutate(data => {
      if (data.crews.some(c => c.crewId.toLowerCase() === crewId.toLowerCase() || c.unit.toLowerCase() === unit.toLowerCase() || (email && c.email === email))) return { conflict: true };
      const crew = { id: crypto.randomUUID(), crewId, name, unit, email, phone, role: str(body.role || 'Compounder', 80), passwordSalt: pass.salt, passwordHash: pass.hash, status: 'offline', online: false, location: null, createdAt: iso(), lastSeenAt: null, activeEmergencyId: null, trips: 0 };
      data.crews.push(crew); return crew;
    });
    if (result.conflict) return send(res, 409, { error: 'Crew ID, unit or email is already registered.' });
    const token = createSession('crew', result.id);
    return send(res, 201, { token, profile: crewPublic(result) });
  }
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'crew' && parts[2] === 'login') {
    if (!allowRateLimit(req, 'crew-login', 12, 10 * 60 * 1000)) return send(res, 429, { error: 'Too many sign-in attempts. Wait before trying again.' });
    const { user: crew, locked } = await signIn('crew', await readBody(req));
    if (locked) return send(res, 429, { error: 'Too many wrong passwords for this account. Wait 10 minutes, then try again.' });
    if (!crew) return send(res, 401, { error: 'Invalid crew ID/email or password.' });
    const token = createSession('crew', crew.id);
    const signedIn = await mutate(d => { const c = d.crews.find(x => x.id === crew.id); c.online = true; c.lastSeenAt = iso(); return c; });
    return send(res, 200, { token, profile: crewPublic(signedIn) });
  }
  if (method === 'POST' && parts[0] === 'auth' && parts[1] === 'logout') {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const s = sessions.get(token);
    if (s) {
      sessions.delete(token);
      if (s.role === 'crew') await mutate(data => { const c = data.crews.find(x => x.id === s.userId); if (c && !c.activeEmergencyId) { c.online = false; c.status = 'offline'; c.lastSeenAt = iso(); } });
    }
    return send(res, 200, { ok: true });
  }

  const session = requireSession(req);
  if (!session) return send(res, 401, { error: 'Your session has ended. Please sign in again.' });

  if (method === 'POST' && parts[0] === 'hospitals' && parts[1] === 'match' && session.role === 'crew') {
    const body = await readBody(req);
    const data = readData();
    const assessment = cleanAssessment(body.patientAssessment);
    let emergency = null;
    if (body.emergencyId) {
      emergency = indexes.get(data).emergencyById.get(str(body.emergencyId, 120));
      const crew = getUser(data, session);
      if (!emergency || !crew || emergency.assignment?.crewId !== crew.crewId || emergency.status !== 'pickedup') {
        return send(res, 403, { error: 'Hospital matching is available only for the picked-up emergency assigned to your crew.' });
      }
    }
    const declinedHospitalIds = new Set(emergency?.declinedHospitalIds || []);
    const origin = validPoint(body.origin) ? { lat: Number(body.origin.lat), lng: Number(body.origin.lng) } : null;
    const hospitals = data.hospitals.filter(h => h.isClaimed && !h.directoryOnly && !declinedHospitalIds.has(h.id) && validPoint(h) && h.resources)
      .map(h => {
        const match = publicResourceMatch(h, assessment);
        const record = hospitalDirectoryRecord(h, true);
        const activeIncoming = (indexes.get(data).referralsByHospital.get(h.id) || []).filter(ref => ['pending', 'accepted', 'arrived'].includes(ref.status)).length;
        // Accepting mode permits concurrent requests; Limited mode preserves
        // its original one-active-referral guard. Actual bed/equipment limits
        // are always rechecked transactionally when staff accepts a referral.
        const capacityAllowsReferral = h.operationalStatus !== 'limited' || activeIncoming < 1;
        return { ...record, match, activeIncomingReferrals: activeIncoming, canReceiveReferrals: !!record.canReceiveReferrals && capacityAllowsReferral };
      })
      .sort((a, b) => Number(!a.canReceiveReferrals) - Number(!b.canReceiveReferrals) ||
        Number(b.match.score || 0) - Number(a.match.score || 0) ||
        (origin ? (distanceKm(origin, { lat: a.lat, lng: a.lng }) ?? Infinity) - (distanceKm(origin, { lat: b.lat, lng: b.lng }) ?? Infinity) : 0) ||
        String(a.hospitalName).localeCompare(String(b.hospitalName)));
    return send(res, 200, { hospitals, excludedHospitalIds: [...declinedHospitalIds] });
  }

  if (method === 'PATCH' && parts[0] === 'hospital' && parts[1] === 'profile' && session.role === 'hospital') {
    const body = await readBody(req);
    const updated = await mutate(data => {
      const h = getUser(data, session); if (!h) return null;
      const next = hospitalProfileFromBody(body, h);
      if (data.hospitals.some(other => other.id !== h.id && other.isClaimed && other.email.toLowerCase() === next.email.toLowerCase())) throw new Error('That hospital email is already registered.');
      const activeReferral = data.hospitalReferrals.some(ref => ref.hospitalId === h.id && ['pending', 'accepted', 'arrived'].includes(ref.status));
      if (activeReferral && (Math.abs(next.lat - Number(h.lat)) > 0.000001 || Math.abs(next.lng - Number(h.lng)) > 0.000001)) {
        throw new Error('Hospital location cannot be changed while an incoming patient referral is active. Complete or decline the referral first.');
      }
      // Profile and inventory are committed in one serialised mutation so a
      // network interruption cannot leave a half-updated hospital record.
      const resources = makeHospitalResources(body, h);
      Object.assign(h, next, { resources, resourcesUpdatedAt: iso(), updatedAt: iso() });
      return hospitalPublic(h);
    });
    return updated ? send(res, 200, { profile: updated }) : send(res, 404, { error: 'Hospital account not found.' });
  }
  if (method === 'PATCH' && parts[0] === 'hospital' && parts[1] === 'resources' && session.role === 'hospital') {
    const body = await readBody(req);
    const updated = await mutate(data => {
      const h = getUser(data, session); if (!h) return null;
      h.resources = makeHospitalResources(body, h);
      h.resourcesUpdatedAt = iso(); h.updatedAt = iso();
      return hospitalPublic(h);
    });
    return updated ? send(res, 200, { profile: updated }) : send(res, 404, { error: 'Hospital account not found.' });
  }
  if (method === 'PATCH' && parts[0] === 'hospital' && parts[1] === 'status' && session.role === 'hospital') {
    const body = await readBody(req), status = str(body.status, 30);
    if (!['accepting', 'limited', 'not_accepting'].includes(status)) return send(res, 400, { error: 'Choose Accepting emergencies, Limited capacity, or Not accepting.' });
    const updated = await mutate(data => { const h = getUser(data, session); if (!h) return null; h.operationalStatus = status; h.updatedAt = iso(); return hospitalPublic(h); });
    return updated ? send(res, 200, { profile: updated }) : send(res, 404, { error: 'Hospital account not found.' });
  }

  if (method === 'POST' && parts[0] === 'emergencies' && parts[1] && parts[2] === 'hospital-referrals' && session.role === 'crew') {
    const body = await readBody(req), requestId = parts[1];
    const result = await mutate(data => {
      const emergency = data.emergencies.find(e => e.id === requestId);
      const crew = getUser(data, session);
      if (!emergency || !crew || emergency.assignment?.crewId !== crew.crewId) throw new Error('This emergency is not assigned to your crew.');
      if (emergency.status !== 'pickedup') throw new Error('A hospital referral can be sent only after patient pickup and intake are recorded.');
      if (!hasFreshAccurateCrewFix(crew, 45000, 80)) throw new Error('We need your exact location before you can contact a hospital. Check GPS and try again.');
      if (emergency.hospitalReferralId) throw new Error('This emergency already has a hospital referral.');
      const dest = body.destination || {};
      const hospital = data.hospitals.find(h => h.id === str(dest.hospitalId, 120) && h.isClaimed);
      if (!hospital) throw new Error('This hospital does not use MediRoute yet. Choose a registered hospital, or use it as a public map destination.');
      if (hospital.operationalStatus === 'not_accepting') throw new Error('This hospital is currently not accepting emergency referrals.');
      const activeIncoming = data.hospitalReferrals.filter(ref => ref.hospitalId === hospital.id && ['pending', 'accepted', 'arrived'].includes(ref.status)).length;
      if (hospital.operationalStatus === 'limited' && activeIncoming >= 1) throw new Error('This hospital is in limited-capacity mode and already has an active incoming referral. Select another hospital.');
      if (!hospital.isClaimed || hospital.directoryOnly || !hospital.resources) throw new Error('This directory listing does not have an active MediRoute receiving account.');
      if ((emergency.declinedHospitalIds || []).includes(hospital.id)) throw new Error('This hospital has already declined this emergency. Select another hospital.');
      const resourceAge = Date.now() - Date.parse(hospital.resourcesUpdatedAt || '');
      if (!Number.isFinite(resourceAge) || resourceAge < 0 || resourceAge > 24 * 60 * 60 * 1000) throw new Error('This hospital has not updated its beds in the last 24 hours, so it cannot take a request yet.');
      if (!validPoint(hospital) || !validPoint(dest.coords)) throw new Error('The selected hospital must have a valid saved map location.');
      if (distanceKm(hospital, dest.coords) > 0.2) throw new Error('The hospital coordinates do not match the registered hospital location. Refresh the directory and select it again.');
      const assessment = cleanAssessment(body.patientAssessment || emergency.patientAssessment);
      const route = body.route ? cleanRoute(body.route) : null;
      const match = publicResourceMatch(hospital, assessment);
      // Partial matches may receive referrals. The receiving hospital still
      // has to review any gaps, and acceptance rechecks/reserves critical bed
      // capacity on the server before the ambulance may start the hospital leg.
      const referral = {
        id: id('HR'), emergencyId: emergency.id, hospitalId: hospital.id,
        hospitalName: hospital.hospitalName, status: 'pending', createdAt: iso(), updatedAt: iso(),
        patientAssessment: assessment,
        match: { bedCategory: match.bedCategory, requiredBeds: match.requiredBeds, requiredEquipment: match.requiredEquipment, requiredSpecialties: match.requiredSpecialties, requiredServices: match.requiredServices, missing: match.missing, matched: match.match, matchedCount: match.matchedCount, totalRequirements: match.totalRequirements, score: match.score, bedAvailable: match.bedAvailable },
        route, resourceReservation: null,
        crewConfirmed: false, hospitalConfirmed: false
      };
      data.hospitalReferrals.unshift(referral);
      emergency.destination = { hospitalId: hospital.id, hospitalName: hospital.hospitalName, name: hospital.hospitalName, address: hospital.address, phone: hospital.phone, coords: { lat: hospital.lat, lng: hospital.lng }, facilities: hospital.resources?.services || [], directoryStatus: 'registered', verificationStatus: hospital.verificationStatus };
      emergency.patientAssessment = assessment;
      emergency.hospitalReferralId = referral.id;
      emergency.hospitalReferral = { id: referral.id, hospitalId: hospital.id, hospitalName: hospital.hospitalName, status: 'pending', updatedAt: referral.updatedAt };
      if (route) emergency.route = route;
      emergency.status = 'awaiting_hospital'; emergency.updatedAt = iso();
      addEvent(emergency, `Incoming patient referral sent to ${hospital.hospitalName}. Waiting for the hospital to accept or decline.`, 'crew', 'info');
      return { emergency: emergencyForCrew(emergency), referral };
    });
    return send(res, 201, result);
  }

  if (method === 'POST' && parts[0] === 'hospital' && parts[1] === 'referrals' && parts[2] && parts[3] === 'respond' && session.role === 'hospital') {
    const body = await readBody(req), referralId = parts[2], decision = str(body.decision, 20);
    if (!['accepted', 'declined'].includes(decision)) return send(res, 400, { error: 'Choose accept or decline.' });
    const result = await mutate(data => {
      const hospital = getUser(data, session); if (!hospital) throw new Error('Hospital account not found.');
      const referral = data.hospitalReferrals.find(r => r.id === referralId && r.hospitalId === hospital.id);
      if (!referral) throw new Error('Incoming referral not found for this hospital.');
      if (referral.status !== 'pending') throw new Error('This referral has already been answered or is no longer pending.');
      const emergency = data.emergencies.find(e => e.id === referral.emergencyId);
      if (!emergency || emergency.status !== 'awaiting_hospital') throw new Error('This emergency is no longer waiting for a hospital response.');
      if (decision === 'declined') {
        referral.status = 'declined'; referral.declineReason = str(body.reason || 'Hospital declined the referral.', 400); referral.updatedAt = iso();
        emergency.declinedHospitalIds ||= [];
        if (!emergency.declinedHospitalIds.includes(hospital.id)) emergency.declinedHospitalIds.push(hospital.id);
        emergency.hospitalReferral.status = 'declined'; emergency.hospitalReferral.updatedAt = iso();
        emergency.hospitalReferral = { ...emergency.hospitalReferral, declineReason: referral.declineReason };
        emergency.destination = null; emergency.hospitalReferralId = null; emergency.status = 'pickedup'; emergency.route = { distanceKm: null, etaMinutes: null, source: 'awaiting new hospital selection', updatedAt: iso() };
        emergency.updatedAt = iso(); addEvent(emergency, `${hospital.hospitalName} declined the incoming referral: ${referral.declineReason}`, 'hospital', 'warn');
      } else {
        if (hospital.operationalStatus === 'not_accepting') throw new Error('Your hospital is marked as not accepting emergencies. Update your availability before accepting.');
        const otherActiveIncoming = data.hospitalReferrals.filter(ref => ref.hospitalId === hospital.id && ref.id !== referral.id && ['pending', 'accepted', 'arrived'].includes(ref.status)).length;
        if (hospital.operationalStatus === 'limited' && otherActiveIncoming >= 1) throw new Error('Your hospital is in limited-capacity mode and another incoming referral is already active.');
        const resourceAge = Date.now() - Date.parse(hospital.resourcesUpdatedAt || '');
        if (!Number.isFinite(resourceAge) || resourceAge < 0 || resourceAge > 24 * 60 * 60 * 1000) throw new Error('Your numbers are more than 24 hours old. Update them before you accept this referral.');
        const currentAssessment = referral.patientAssessment || emergency.patientAssessment || {};
        const currentMatch = publicResourceMatch(hospital, currentAssessment);
        if (!currentMatch.bedAvailable) throw new Error(`The requested ${currentMatch.bedCategory} bed capacity is not currently available. The hospital cannot accept this referral until bed capacity is available.`);
        const nonBedGaps = currentMatch.requirements.filter(item => !item.matched && !item.key.startsWith('bed:')).map(item => item.label);
        if (nonBedGaps.length && body.acknowledgeGaps !== true) {
          throw new Error('This referral has unmet non-bed requirements. A hospital administrator must explicitly acknowledge the reported gaps before accepting.');
        }
        const reservation = reserveHospitalResources(hospital, currentAssessment);
        referral.resourceReservation = reservation;
        referral.gapsAcknowledgedAt = nonBedGaps.length ? iso() : null;
        referral.gapsAcknowledgedBy = nonBedGaps.length ? hospital.id : null;
        referral.status = 'accepted'; referral.acceptedAt = iso(); referral.updatedAt = iso();
        emergency.hospitalReferral.status = 'accepted'; emergency.hospitalReferral.updatedAt = iso();
        emergency.status = 'enroute'; emergency.updatedAt = iso();
        addEvent(emergency, `${hospital.hospitalName} accepted the referral and reserved ${reservation.beds} ${reservation.bedCategory} bed(s). Ambulance may begin the hospital journey.`, 'hospital', 'success');
      }
      addContactAlert(emergency, decision === 'accepted' ? 'Hospital accepted incoming patient' : 'Hospital declined incoming patient');
      return { referral, emergency: emergencyForHospital(emergency), hospital: hospitalPublic(hospital) };
    });
    return send(res, 200, result);
  }

  if (method === 'POST' && parts[0] === 'hospital' && parts[1] === 'referrals' && parts[2] && parts[3] === 'receive' && session.role === 'hospital') {
    const referralId = parts[2];
    const body = await readBody(req);
    const result = await mutate(data => {
      const hospital = getUser(data, session); if (!hospital) throw new Error('Hospital account not found.');
      const referral = data.hospitalReferrals.find(r => r.id === referralId && r.hospitalId === hospital.id);
      if (!referral || !['arrived'].includes(referral.status)) throw new Error('Patient can be marked received only after the ambulance has arrived at this hospital.');
      const emergency = data.emergencies.find(e => e.id === referral.emergencyId);
      if (!emergency || emergency.status !== 'arrived') throw new Error('The ambulance has not arrived yet.');
      if (!referral.resourceReservation) throw new Error('No bed/resource reservation exists for this referral.');
      const bloodUsed = body.bloodUsed && typeof body.bloodUsed === 'object' ? body.bloodUsed : {};
      for (const item of referral.resourceReservation.blood || []) {
        const requested = Number(bloodUsed[item.group] || 0);
        if (!Number.isInteger(requested) || requested < 0 || requested > item.units) throw new Error(`Blood units used for ${item.group} must be between 0 and ${item.units}.`);
      }
      releaseHospitalReservation(hospital, referral, true, bloodUsed);
      referral.status = 'received'; referral.receivedAt = iso(); referral.updatedAt = iso();
      // Keep the emergency's compact referral projection in sync as well as
      // the hospital's full referral record. Patient and crew snapshots read
      // this projection, so they must see receipt without a status transition.
      if (emergency.hospitalReferral) {
        emergency.hospitalReferral.status = 'received';
        emergency.hospitalReferral.updatedAt = iso();
      }
      emergency.handover ||= { crewConfirmed: false, hospitalConfirmed: false };
      emergency.handover.hospitalConfirmed = true; emergency.handover.hospitalConfirmedAt = iso();
      emergency.updatedAt = iso(); addEvent(emergency, `${hospital.hospitalName} confirmed that the patient was received. Bed reservation moved to occupied.`, 'hospital', 'success');
      addContactAlert(emergency, 'Hospital confirmed patient receipt');
      const completed = completeEmergencyIfReady(data, emergency, referral);
      return { referral, emergency: emergencyForHospital(emergency), completed, hospital: hospitalPublic(hospital) };
    });
    return send(res, 200, result);
  }

  if (method === 'POST' && parts[0] === 'hospital' && parts[1] === 'referrals' && parts[2] && parts[3] === 'discharge' && session.role === 'hospital') {
    const referralId = parts[2];
    const result = await mutate(data => {
      const hospital = getUser(data, session); if (!hospital) throw new Error('Hospital account not found.');
      const referral = data.hospitalReferrals.find(r => r.id === referralId && r.hospitalId === hospital.id);
      if (!referral || referral.status !== 'received') throw new Error('Only a received patient case can be discharged.');
      const emergency = data.emergencies.find(e => e.id === referral.emergencyId);
      if (!emergency || emergency.status !== 'completed') throw new Error('Complete the ambulance/hospital handover before recording a patient discharge.');
      releaseHospitalUse(hospital, referral);
      referral.status = 'discharged'; referral.dischargedAt = iso(); referral.updatedAt = iso();
      addEvent(emergency, `${hospital.hospitalName} recorded patient discharge and released the allocated bed/equipment.`, 'hospital', 'success');
      return { referral, hospital: hospitalPublic(hospital) };
    });
    return send(res, 200, result);
  }

  if (method === 'POST' && parts[0] === 'hospital' && parts[1] === 'admissions' && parts.length === 2 && session.role === 'hospital') {
    const body = await readBody(req);
    const result = await mutate(data => {
      const hospital = getUser(data, session); if (!hospital) throw new Error('Hospital account not found.');
      const resources = hospital.resources;
      if (!resources || !hospital.resourcesUpdatedAt) throw new Error('Complete and save the hospital resource profile before recording an admission.');
      const resourceAge = Date.now() - Date.parse(hospital.resourcesUpdatedAt);
      if (!Number.isFinite(resourceAge) || resourceAge < 0 || resourceAge > 24 * 60 * 60 * 1000) throw new Error('Your numbers are more than 24 hours old. Update them before you record an admission.');
      const caseReference = str(body.caseReference || '', 80);
      if (caseReference && data.hospitalAdmissions.some(a => a.hospitalId === hospital.id && a.caseReference.toLowerCase() === caseReference.toLowerCase())) throw new Error('That hospital case reference has already been recorded.');
      const category = str(body.bedCategory || 'general', 20).toLowerCase();
      if (!['general', 'icu', 'emergency', 'trauma', 'isolation'].includes(category)) throw new Error('Choose a valid bed category.');
      const bed = resources.categories?.[category];
      if (!bed || Number(bed.available || 0) < 1) throw new Error(`No ${category} beds are currently available.`);
      const rawEquipment = Array.isArray(body.equipment) ? body.equipment : [];
      const requestedEquipment = new Map();
      for (const entry of rawEquipment) {
        const name = str(typeof entry === 'string' ? entry : entry?.name, 100);
        if (!name) continue;
        const quantity = toCount(typeof entry === 'string' ? 1 : entry?.quantity, `${name} quantity`, 1);
        if (quantity === 0) continue;
        requestedEquipment.set(name, (requestedEquipment.get(name) || 0) + quantity);
      }
      const equipmentAllocations = [];
      for (const [name, quantity] of requestedEquipment) {
        const item = resources.equipment.find(x => x.name === name);
        if (!item || item.operational === false || Number(item.available || 0) < quantity) throw new Error(`${name} does not have ${quantity} operational unit(s) available for this admission.`);
        equipmentAllocations.push({ name: item.name, quantity });
      }
      const bloodUsedInput = body.bloodUsed && typeof body.bloodUsed === 'object' ? body.bloodUsed : {};
      const bloodUsed = [];
      for (const [group, raw] of Object.entries(bloodUsedInput)) {
        const units = toCount(raw, `${group} blood units`);
        if (!units) continue;
        const item = resources.bloodGroups.find(x => x.group === group);
        if (!item || Number(item.available || 0) < units) throw new Error(`${group} blood inventory does not have ${units} available unit(s).`);
        bloodUsed.push({ group, units });
      }
      bed.available -= 1; bed.occupied += 1;
      resources.availableBeds -= 1; resources.occupiedBeds += 1;
      for (const allocation of equipmentAllocations) {
        const item = resources.equipment.find(x => x.name === allocation.name);
        item.available -= allocation.quantity; item.inUse += allocation.quantity;
      }
      for (const used of bloodUsed) {
        const item = resources.bloodGroups.find(x => x.group === used.group);
        item.available -= used.units; item.units -= used.units;
      }
      const admission = {
        id: id('ADM'), hospitalId: hospital.id,
        caseReference: caseReference || `WALKIN-${Date.now().toString(36).toUpperCase()}`,
        bedCategory: category, equipment: equipmentAllocations, bloodUsed,
        status: 'admitted', admittedAt: iso(), dischargedAt: null
      };
      data.hospitalAdmissions.unshift(admission);
      hospital.resourcesUpdatedAt = iso(); hospital.updatedAt = iso();
      addEventToHospitalAdmission(admission, 'Walk-in admission recorded; bed and selected reusable equipment are now occupied/in use.');
      return { admission, hospital: hospitalPublic(hospital) };
    });
    return send(res, 201, result);
  }

  if (method === 'POST' && parts[0] === 'hospital' && parts[1] === 'admissions' && parts[2] && parts[3] === 'discharge' && session.role === 'hospital') {
    const admissionId = parts[2];
    const result = await mutate(data => {
      const hospital = getUser(data, session); if (!hospital) throw new Error('Hospital account not found.');
      const admission = data.hospitalAdmissions.find(a => a.id === admissionId && a.hospitalId === hospital.id);
      if (!admission || admission.status !== 'admitted') throw new Error('This walk-in admission is not active or has already been discharged.');
      const bed = hospital.resources?.categories?.[admission.bedCategory];
      if (!bed || bed.occupied < 1) throw new Error('The allocated occupied bed could not be reconciled. Check the hospital resource ledger.');
      bed.occupied -= 1; bed.available += 1;
      hospital.resources.occupiedBeds = Math.max(0, Number(hospital.resources.occupiedBeds || 0) - 1);
      hospital.resources.availableBeds += 1;
      for (const allocation of admission.equipment || []) {
        const item = hospital.resources.equipment.find(x => x.name === allocation.name);
        if (item) { item.inUse = Math.max(0, Number(item.inUse || 0) - allocation.quantity); item.available += allocation.quantity; }
      }
      admission.status = 'discharged'; admission.dischargedAt = iso();
      hospital.resourcesUpdatedAt = iso(); hospital.updatedAt = iso();
      return { admission, hospital: hospitalPublic(hospital) };
    });
    return send(res, 200, result);
  }

  if (method === 'GET' && parts[0] === 'snapshot') {
    const data = readData();
    return send(res, 200, snapshotFor(data, session));
  }

  if (method === 'PATCH' && parts[0] === 'patient' && parts[1] === 'profile' && session.role === 'patient') {
    const body = await readBody(req);
    const profile = await mutate(data => {
      const p = getUser(data, session); if (!p) return null;
      if (p.guest) throw new Error('Create an account to save a profile. Your emergency request works without one.');
      const nextEmail = str(body.email || p.email, 180).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) throw new Error('Enter a valid email address.');
      if (data.patients.some(other => other.id !== p.id && other.email === nextEmail)) throw new Error('That email address is already used by another patient account.');
      if (!validPhone(body.phone)) throw new Error('Enter a valid phone number (7 to 15 digits).');
      p.name = str(body.name || p.name, 120); p.email = nextEmail; p.phone = str(body.phone, 40); p.blood = str(body.blood, 20);
      const contacts = Array.isArray(body.emergencyContacts) ? body.emergencyContacts.slice(0, 2).map(safeContact) : p.emergencyContacts || [];
      for (const c of contacts) if ((c.name || c.phone || c.relationship || c.consented) && (!c.name || !c.phone || !validPhone(c.phone))) throw new Error('Each configured emergency contact needs a name and a valid mobile number.');
      p.emergencyContacts = contacts; p.emergencyContact = contacts.find(c => c.phone)?.phone || '';
      p.updatedAt = iso();
      return profileForPatient(p);
    });
    return profile ? send(res, 200, { profile }) : send(res, 404, { error: 'Patient account not found.' });
  }

  if (method === 'PATCH' && parts[0] === 'crew' && parts[1] === 'status' && session.role === 'crew') {
    const body = await readBody(req), status = str(body.status, 20);
    if (!['available', 'break', 'offline'].includes(status)) return send(res, 400, { error: 'Invalid crew availability status.' });
    const result = await mutate(data => {
      const c = getUser(data, session); if (!c) return null;
      if (c.activeEmergencyId) return { conflict: true };
      c.status = status; c.online = status !== 'offline'; c.lastSeenAt = iso();
      dispatchWaiting(data);
      return crewPublic(c);
    });
    if (result?.conflict) return send(res, 409, { error: 'Complete the current assignment before changing availability.' });
    return result ? send(res, 200, { crew: result }) : send(res, 404, { error: 'Crew account not found.' });
  }
  if (method === 'POST' && parts[0] === 'crew' && parts[1] === 'heartbeat' && session.role === 'crew') {
    const result = await mutate(data => { const c = getUser(data, session); if (!c) return null; c.online = c.status !== 'offline'; c.lastSeenAt = iso(); dispatchWaiting(data); return crewPublic(c); });
    return result ? send(res, 200, { crew: result }) : send(res, 404, { error: 'Crew account not found.' });
  }
  if (method === 'POST' && parts[0] === 'crew' && parts[1] === 'location' && session.role === 'crew') {
    const body = await readBody(req), point = cleanPoint(body);
    if (!point) return send(res, 400, { error: 'A valid device GPS latitude and longitude are required.' });
    if (!body.at || !Number.isFinite(Date.parse(body.at)) || Date.now() - Date.parse(point.at) > 30000 || Date.parse(point.at) > Date.now() + 5000) return send(res, 400, { error: 'The device GPS fix is stale. Wait for a fresh location reading.' });
    if (body.accuracy === null || body.accuracy === undefined || body.accuracy === '' || !Number.isFinite(Number(body.accuracy)) || Number(body.accuracy) <= 0 || Number(body.accuracy) > 500) return send(res, 400, { error: 'GPS accuracy must be available and no worse than 500 metres.' });
    const result = await mutate(data => {
      const c = getUser(data, session); if (!c) return null;
      c.location = point; c.lastSeenAt = iso(); c.online = true;
      if (c.activeEmergencyId) {
        const e = data.emergencies.find(x => x.id === c.activeEmergencyId);
        if (e) {
          e.ambulanceLocation = point; e.updatedAt = iso();
          if (e.status === 'assigned') { e.status = 'approaching'; addEvent(e, 'Ambulance began travelling toward the pickup location.', 'crew'); addContactAlert(e, 'Ambulance approaching'); }
        }
      }
      dispatchWaiting(data);
      return { crew: crewPublic(c), assignedEmergencyId: c.activeEmergencyId || null };
    });
    return result ? send(res, 200, result) : send(res, 404, { error: 'Crew account not found.' });
  }

  if (method === 'POST' && parts[0] === 'emergencies' && parts.length === 1) {
    if (!allowRateLimit(req, `emergency:${session.userId}`, 5, 10 * 60 * 1000)) return send(res, 429, { error: 'Too many emergency requests were submitted. Contact local emergency services if immediate help is required.' });
    if (session.role !== 'patient') return send(res, 403, { error: 'Only a signed-in patient can create an emergency request.' });
    const body = await readBody(req);
    const created = await mutate(data => {
      const patient = getUser(data, session);
      if (!patient) throw new Error('Patient account not found.');
      const alreadyActive = data.emergencies.find(e => e.patientId === patient.id && !['completed', 'cancelled'].includes(e.status));
      if (alreadyActive) throw new Error('You already have an active emergency request. Follow or cancel that request before creating another.');
      const emergency = makeEmergency(body, patient);
      data.emergencies.unshift(emergency);
      addEvent(emergency, 'Emergency request submitted and added to nearest-ambulance dispatch.', 'patient', 'success');
      addContactAlert(emergency, 'Emergency request created');
      assignNearest(data, emergency);
      return publicEmergency(emergency);
    });
    return send(res, 201, { emergency: created });
  }

  if (method === 'PATCH' && parts[0] === 'emergencies' && parts[1]) {
    const requestId = parts[1], body = await readBody(req);
    const updated = await mutate(data => {
      const e = data.emergencies.find(x => x.id === requestId); if (!e) return null;
      if (session.role === 'patient') {
        if (e.patientId !== session.userId) throw new Error('You cannot access this emergency request.');
        // Patients may cancel only before the patient is
        // picked up. They cannot alter dispatch, crew, intake or destination data.
        if (body.status !== 'cancelled') throw new Error('Patients can only cancel their own request.');
        if (!['searching', 'assigned', 'approaching', 'at_pickup'].includes(e.status)) {
          throw new Error('This request can no longer be cancelled from the patient portal because pickup has progressed.');
        }
      } else if (session.role === 'crew') {
        if (e.assignment?.crewId !== getUser(data, session)?.crewId) throw new Error('This emergency is not assigned to your crew.');
      } else throw new Error('This action is not permitted.');

      // A closed journey is a record. Confirming it twice must not free the crew or count the trip again.
      if (['completed', 'cancelled'].includes(e.status)) {
        if (body.status === e.status) return publicEmergency(e);
        throw new Error('This journey is already closed.');
      }
      const oldStatus = e.status;
      if (session.role === 'crew') {
        if (body.status && !['at_pickup', 'pickedup', 'enroute', 'arrived', 'completed', 'cancelled'].includes(body.status)) throw new Error('Invalid journey transition.');
        const allowedNext = { assigned: ['at_pickup', 'cancelled'], approaching: ['at_pickup', 'cancelled'], at_pickup: ['pickedup', 'cancelled'], pickedup: ['enroute', 'cancelled'], enroute: ['arrived', 'cancelled'], arrived: ['completed'] };
        if (body.status && body.status !== e.status && !(allowedNext[e.status] || []).includes(body.status)) throw new Error('That journey transition is not valid from the current status (' + e.status + ').');
        if (body.status === 'enroute') {
          const selectedId = str(body.destination?.hospitalId || body.destination?.id || '', 120);
          const registeredHospital = selectedId && data.hospitals.find(h => h.id === selectedId && h.isClaimed);
          if (registeredHospital || e.hospitalReferralId) throw new Error('Registered MediRoute hospitals must explicitly accept a referral before the hospital journey can begin. Send a hospital referral instead.');
        }
        const actingCrew = getUser(data, session);
        if (body.status === 'at_pickup') {
          if (!hasFreshAccurateCrewFix(actingCrew, 45000, 80) || distanceKm(actingCrew.location, e.pickupLocation?.coords) > 0.15) {
            throw new Error('Pickup arrival can only be confirmed when the ambulance device GPS is fresh, accurate, and within 150 metres of the pickup point.');
          }
        }
        if (body.status === 'arrived') {
          if (!e.destination?.coords || !hasFreshAccurateCrewFix(actingCrew, 45000, 80) || distanceKm(actingCrew.location, e.destination.coords) > 0.15) {
            throw new Error('Hospital arrival can only be confirmed when the ambulance device GPS is fresh, accurate, and within 150 metres of the selected hospital.');
          }
          const referral = e.hospitalReferralId && data.hospitalReferrals.find(r => r.id === e.hospitalReferralId);
          if (referral && referral.status === 'accepted') {
            referral.status = 'arrived'; referral.arrivedAt = iso(); referral.updatedAt = iso();
            if (e.hospitalReferral) { e.hospitalReferral.status = 'arrived'; e.hospitalReferral.updatedAt = iso(); }
          }
        }
        if (body.status === 'completed') {
          const referral = e.hospitalReferralId && data.hospitalReferrals.find(r => r.id === e.hospitalReferralId);
          e.handover ||= { crewConfirmed: false, hospitalConfirmed: false };
          e.handover.crewConfirmed = true; e.handover.crewConfirmedAt = iso();
          if (referral) {
            referral.crewConfirmed = true; referral.crewConfirmedAt = iso(); referral.updatedAt = iso();
            if (referral.status !== 'received') {
              // Hospital receipt and crew handover are separate acknowledgements.
              // Keep the trip active until the hospital confirms receipt.
              e.status = 'arrived';
              e.handover.waitingForHospital = true;
              addEvent(e, 'Ambulance crew confirmed handover; waiting for hospital staff to confirm receipt.', 'crew', 'info');
            } else {
              e.status = 'arrived';
              completeEmergencyIfReady(data, e, referral);
            }
          } else {
            // Public map listing fallback has no connected hospital account.
            // Keep the legacy one-sided handover path, clearly recorded as external.
            e.status = 'completed';
            const crew = getUser(data, session);
            if (crew) { crew.status = 'available'; crew.activeEmergencyId = null; crew.trips = Number(crew.trips || 0) + 1; crew.lastSeenAt = iso(); }
            dispatchWaiting(data);
          }
        } else if (body.status) {
          e.status = body.status;
        }
        if (body.patientAssessment) e.patientAssessment = cleanAssessment(body.patientAssessment);
        if (body.destination && body.status === 'enroute') {
          if (!str(body.destination.hospitalName || body.destination.name, 200) || !validPoint(body.destination.coords)) throw new Error('Choose a hospital with a valid map location before starting the hospital journey.');
          e.destination = { hospitalId: str(body.destination.hospitalId || body.destination.id || '', 120), hospitalName: str(body.destination.hospitalName || body.destination.name, 200), name: str(body.destination.name || body.destination.hospitalName, 200), address: str(body.destination.address, 500), phone: str(body.destination.phone, 40), coords: cleanPoint(body.destination.coords), facilities: Array.isArray(body.destination.facilities) ? body.destination.facilities.slice(0, 30).map(x => str(x, 100)) : [] };
        }
        if (body.route) {
          e.route = cleanRoute(body.route);
          if (e.assignment) { e.assignment.distanceKm = e.route.distanceKm; e.assignment.etaMinutes = e.route.etaMinutes; }
        }
        if (body.ambulanceLocation && validPoint(body.ambulanceLocation)) e.ambulanceLocation = cleanPoint(body.ambulanceLocation);
      } else {
        e.status = 'cancelled';
      }
      e.updatedAt = iso();
      if (body.status && e.status !== oldStatus) {
        addEvent(e, body.eventMessage || ('Journey status updated to ' + e.status.replace(/_/g, ' ') + '.'), session.role, ['completed', 'cancelled'].includes(e.status) ? 'success' : 'info');
        const alertEvent = ({ at_pickup: 'Ambulance arrived at pickup', pickedup: 'Patient picked up', enroute: 'Ambulance en route to hospital', arrived: 'Ambulance arrived at hospital', completed: 'Patient handover completed', cancelled: 'Emergency request cancelled' })[e.status];
        if (alertEvent) addContactAlert(e, alertEvent);
      }
      if (e.status === 'cancelled') {
        const referral = e.hospitalReferralId && data.hospitalReferrals.find(r => r.id === e.hospitalReferralId);
        if (referral && referral.resourceReservation && !referral.resourceReservation.convertedAt) {
          const hospital = data.hospitals.find(h => h.id === referral.hospitalId);
          releaseHospitalReservation(hospital, referral, false);
        }
        if (referral) { referral.status = 'cancelled'; referral.updatedAt = iso(); }
        const crew = data.crews.find(c => c.crewId === e.assignment?.crewId);
        if (crew) { crew.status = 'available'; crew.activeEmergencyId = null; crew.lastSeenAt = iso(); }
        dispatchWaiting(data);
      }
      return publicEmergency(e);
    });
    if (!updated) return send(res, 404, { error: 'Emergency was not found.' });
    return session.role === 'crew' ? send(res, 200, { emergency: emergencyForCrew(updated) }) : send(res, 200, { emergency: updated });
  }

  return send(res, 404, { error: 'Unknown MediRoute API route.' });
}

function localIPv4() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) for (const e of entries || []) if (e.family === 'IPv4' && !e.internal) out.push(e.address);
  return out;
}

async function notFound(req, res) {
  const page = await fs.promises.readFile(path.join(ROOT, '404.html')).catch(() => 'Page not found.');
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : page);
}

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Only GET and HEAD are supported for static files.' });
  let reqPath;
  try { reqPath = decodeURIComponent(url.pathname); }
  catch { return send(res, 400, { error: 'Invalid URL.' }); }
  if (/^\/(patient|ambulance|hospital)$/.test(reqPath)) { res.writeHead(302, { Location: reqPath + '/' }); return res.end(); }
  if (reqPath === '/') reqPath = '/index.html';
  else if (reqPath.endsWith('/')) reqPath += 'index.html';
  let filePath = path.resolve(ROOT, '.' + reqPath);
  // Allow-list on the resolved path: the JSON data store holds account hashes and
  // patient profiles, and a block-list is bypassed by /Data/ or encoded slashes.
  if (!PUBLIC_FILES.test(path.relative(ROOT, filePath).split(path.sep).join('/'))) return notFound(req, res);
  try {
    const stat = await fs.promises.stat(filePath); if (!stat.isFile()) throw new Error('Not a file');
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    // Browsers keep the file and ask on each load; an unchanged file costs an empty 304.
    const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    if (String(req.headers['if-none-match'] || '').includes(etag)) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': type, ETag: etag, 'Cache-Control': 'no-cache', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'geolocation=(self)', 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  } catch { return notFound(req, res); }
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); }
  catch { return send(res, 400, { error: 'Invalid URL.' }); }
  if (url.pathname.startsWith('/api/')) {
    try { await api(req, res, url); }
    catch (error) { if (!res.headersSent) send(res, 400, { error: error.message || 'MediRoute API error.' }); }
    return;
  }
  return serveStatic(req, res, url);
});

server.listen(PORT, HOST, () => {
    const actualPort = server.address().port;
    console.log('\nMediRoute live field-test server is running.');
    console.log('Role selection: http://localhost:' + actualPort + '/');
    console.log('Patient portal: http://localhost:' + actualPort + '/patient/');
    console.log('Ambulance portal: http://localhost:' + actualPort + '/ambulance/');
    console.log('Hospital portal: http://localhost:' + actualPort + '/hospital/');
    console.log('\nLAN addresses (for same-Wi-Fi access; use HTTPS for device GPS):');
    localIPv4().forEach(ip => console.log('  http://' + ip + ':' + actualPort + '/'));
    console.log('\nNo accounts are pre-created. Register a patient and ambulance crew account in their respective portals.');
    console.log('Use HTTPS for real device geolocation. Do not use this field-test build for real emergency dispatch.\n');
  });

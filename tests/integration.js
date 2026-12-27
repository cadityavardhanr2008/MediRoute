'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediroute-three-role-'));
const dataFile = path.join(tempDir, 'mediroute-data.json');
let child;
let baseUrl;
let stdout = '';
let stderr = '';

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForServer() {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const match = stdout.match(/Role selection: http:\/\/localhost:(\d+)\//);
    if (match) { baseUrl = `http://127.0.0.1:${match[1]}`; return; }
    if (child.exitCode !== null) throw new Error(`Server exited early.\n${stdout}\n${stderr}`);
    await sleep(100);
  }
  throw new Error(`Server startup timed out.\n${stdout}\n${stderr}`);
}

async function request(route, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(baseUrl + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

function gps(lat, lng, accuracy = 12) {
  return { lat, lng, accuracy, source: 'device', at: new Date().toISOString() };
}

function patientAssessment() {
  return {
    name: 'Field Test Patient', age: 34, sex: 'Not stated', symptoms: 'Automated field test',
    pulse: 92, bp: '120/80', spo2: 94, temp: 37, avpu: 'Alert',
    needs: ['Oxygen support', 'Trauma and orthopaedics', 'Emergency Department'],
    bedType: 'ICU bed', minBeds: 1, bloodGroups: ['O+'], bloodUnitsRequired: 1,
    given: 'No treatment recorded'
  };
}

function hospitalRegistrationBody() {
  return {
    hospitalName: 'Hanamkonda Integrated Care Centre', license: 'FIELD-TEST-REG-001',
    contactName: 'Hospital Administrator', designation: 'Administrator',
    phone: '+919000000101', email: 'hospital@example.test', emergencyPhone: '+919000000102',
    address: 'Opposite KUDA Office, Hanamkonda', city: 'Hanamkonda', district: 'Hanumakonda',
    state: 'Telangana', pin: '506001', latitude: 18.0075833, longitude: 79.5654389,
    locationSource: 'map-pin',
    username: 'hanamkonda-care', password: 'HospitalPass!28',
    totalBeds: 10, availableBeds: 8, occupiedBeds: 2, reservedBeds: 0,
    icuBeds: 1, availableIcuBeds: 1,
    emergencyBeds: 1, availableEmergencyBeds: 1,
    traumaBeds: 0, availableTraumaBeds: 0,
    isolationBeds: 0, availableIsolationBeds: 0,
    specialties: ['Trauma Care'],
    services: ['Emergency Department'],
    equipment: ['Oxygen Units', 'Patient Monitors'],
    'equipmentQty_Oxygen Units': 2,
    'equipmentOperational_Oxygen Units': 'true',
    'equipmentQty_Patient Monitors': 2,
    'equipmentOperational_Patient Monitors': 'true',
    bloodGroups: ['O+'], 'bloodUnits_O+': 2,
    doctorDetails: 'Trauma and emergency team', otherEquipment: '', rareBloodGroups: ''
  };
}

async function registerPatient(email, name) {
  const result = await request('/api/auth/patient/register', { method: 'POST', body: {
    name, email, phone: '+919000000201', blood: 'O+', password: 'PatientPass!28'
  } });
  assert.equal(result.status, 201, `${email} patient account registers`);
  assert.ok(result.payload.token, 'patient receives a session token');
  assert.equal(Object.hasOwn(result.payload.profile, 'passwordHash'), false, 'password hashes are not included in public profiles');
  return result.payload.token;
}

async function registerCrew(crewId, email, unit) {
  const result = await request('/api/auth/crew/register', { method: 'POST', body: {
    name: `Field Crew ${crewId}`, crewId, unit, role: 'Emergency medical technician',
    email, phone: '+919000000301', password: 'CrewPassword!28'
  } });
  assert.equal(result.status, 201, `${crewId} crew account registers`);
  assert.ok(result.payload.token, 'crew receives a session token');
  return result.payload.token;
}

async function createPatientEmergency(patientToken, name, pickup) {
  return request('/api/emergencies', { method: 'POST', token: patientToken, body: {
    pickupLocation: { address: `${name} confirmed pickup`, coords: pickup, source: 'device' },
    details: { type: 'Breathing difficulty', description: 'Automated integration test' }
  } });
}

async function takeCrewToPickup(crewToken, emergencyId, pickup, crewStart) {
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crewToken, body: gps(crewStart.lat, crewStart.lng) })).status, 200, 'crew publishes a fresh GPS fix');
  await sleep(20);
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crewToken, body: gps(pickup.lat, pickup.lng) })).status, 200, 'crew publishes a pickup-area GPS fix');
  const atPickup = await request(`/api/emergencies/${emergencyId}`, { method: 'PATCH', token: crewToken, body: { status: 'at_pickup' } });
  assert.equal(atPickup.status, 200, 'crew arrival at pickup passes the GPS geofence');
  const picked = await request(`/api/emergencies/${emergencyId}`, { method: 'PATCH', token: crewToken, body: { status: 'pickedup', patientAssessment: { ...patientAssessment(), isAdmin: true }, destination: { name: 'Elsewhere', coords: { lat: 18, lng: 79 } } } });
  assert.equal(picked.status, 200, 'crew records patient pickup and intake');
  assert.ok(!('isAdmin' in picked.payload.emergency.patientAssessment) && !picked.payload.emergency.destination, 'unknown intake fields and an early destination are ignored');
}

async function sendReferral(crewToken, emergencyId, hospital, assessment = patientAssessment(), route = { distanceKm: 4.2, etaMinutes: 12, source: 'integration-test road route', geometry: [[17.99,79.56],[18.0,79.56],[18.0075833,79.5654389]] }) {
  const body = {
    destination: { hospitalId: hospital.id, coords: { lat: hospital.lat, lng: hospital.lng } },
    patientAssessment: assessment
  };
  if (route) body.route = route;
  return request(`/api/emergencies/${emergencyId}/hospital-referrals`, { method: 'POST', token: crewToken, body });
}

async function run() {
  // Verify the destructive reset utility is protected by an explicit opt-in
  // and, when confirmed, clears every entity type from a chosen data directory.
  const resetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediroute-reset-check-'));
  const resetFile = path.join(resetDir, 'mediroute-data.json');
  fs.writeFileSync(resetFile, JSON.stringify({ schemaVersion: 4, patients: [{ id: 'old' }], crews: [{ id: 'old' },], hospitals: [{ id: 'old' }], emergencies: [{ id: 'old' }], hospitalReferrals: [{ id: 'old' }], hospitalAdmissions: [{ id: 'old' }] }));
  const resetEnv = { ...process.env, DATA_DIR: resetDir };
  const guardedReset = spawnSync(process.execPath, [path.join(root, 'reset-data.js')], { env: resetEnv, encoding: 'utf8' });
  assert.equal(guardedReset.status, 1, 'data reset refuses to run without explicit confirmation');
  assert.equal(JSON.parse(fs.readFileSync(resetFile, 'utf8')).patients.length, 1, 'unconfirmed reset leaves existing data untouched');
  const confirmedReset = spawnSync(process.execPath, [path.join(root, 'reset-data.js')], { env: { ...resetEnv, MEDIROUTE_CONFIRM_RESET: 'YES' }, encoding: 'utf8' });
  assert.equal(confirmedReset.status, 0, `confirmed reset succeeds: ${confirmedReset.stderr}`);
  const resetResult = JSON.parse(fs.readFileSync(resetFile, 'utf8'));
  for (const key of ['patients', 'crews', 'hospitals', 'emergencies', 'hospitalReferrals', 'hospitalAdmissions']) {
    assert.deepEqual(resetResult[key], [], `confirmed reset clears ${key}`);
  }

  child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: tempDir, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  await waitForServer();

  // Checked on the database a new install creates, never on the real data folder.
  const firstData = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(firstData.schemaVersion, 4, 'initial database schema is current');
  for (const key of ['patients', 'crews', 'hospitals', 'emergencies', 'hospitalReferrals', 'hospitalAdmissions']) {
    assert.deepEqual(firstData[key], [], `a new database starts with no ${key}`);
  }

  for (const asset of [
    '/', '/patient/', '/ambulance/', '/hospital/', '/gateway.css', '/shared-sync.js',
    '/patient/map-services.js', '/patient/app.js', '/ambulance/app.js', '/hospital/app.js',
    '/hospital/styles.css', '/logo.svg', '/icons.svg'
  ]) {
    const served = await fetch(baseUrl + asset);
    assert.equal(served.status, 200, `static route ${asset} is served`);
  }

  const logo = await fetch(baseUrl + '/logo.svg');
  assert.equal(logo.headers.get('cache-control'), 'no-cache', 'static files are kept and revalidated');
  const unchanged = await fetch(baseUrl + '/logo.svg', { headers: { 'If-None-Match': logo.headers.get('etag') }, cache: 'no-store' });
  assert.equal(unchanged.status, 304, 'an unchanged static file is not sent again');

  const health = await request('/api/health');
  assert.equal(health.status, 200, 'health endpoint responds');
  assert.equal(health.payload.schemaVersion, 4, 'schema version is current');

  const initialData = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(initialData.schemaVersion, 4);
  assert.deepEqual(initialData.patients, [], 'database starts with no patient accounts');
  assert.deepEqual(initialData.crews, [], 'database starts with no ambulance accounts');
  assert.deepEqual(initialData.emergencies, [], 'database starts with no emergency requests');
  assert.deepEqual(initialData.hospitalReferrals, [], 'database starts with no hospital referrals');
  assert.deepEqual(initialData.hospitalAdmissions, [], 'database starts with no direct hospital admissions');
  assert.deepEqual(initialData.hospitals, [], 'database starts with no hospital accounts or location records');
  assert.deepEqual(initialData.hospitalAdmissions, [], 'database starts with no direct admissions');
  assert.equal((await request('/data/mediroute-data.json')).status, 404, 'private data file is not publicly served');
  for (const hidden of ['/Data/mediroute-data.json', '/x%2f..%2fdata/mediroute-data.json', '/patient/%2e%2e%2fdata/mediroute-data.json', '/server.js', '/package.json', '/README.md']) {
    assert.equal((await fetch(baseUrl + hidden)).status, 404, `${hidden} is not publicly served`);
  }
  const missing = await fetch(baseUrl + '/nope');
  assert.ok(missing.status === 404 && /Page not found/.test(await missing.text()), 'an unknown address shows the 404 page');
  assert.match(missing.headers.get('content-security-policy'), /script-src 'self' https:\/\/unpkg\.com\/leaflet@1\.9\.4\/;/, 'pages only run their own scripts and the map library');
  const guesses = [];
  for (let i = 0; i < 21; i++) guesses.push((await fetch(baseUrl + '/api/auth/patient/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.8.${i}` }, body: JSON.stringify({ identifier: 'guessed@example.test', password: 'wrong-guess' }) })).status);
  assert.deepEqual([guesses[19], guesses[20]], [401, 429], 'one account locks even when every guess comes from a new address');
  assert.equal((await request('/api/auth/patient/register', { method: 'POST', body: { name: 'Bad Phone', email: 'bad-phone@example.test', phone: '12', password: 'PatientPass!28' } })).status, 400, 'a phone number that cannot be called is rejected');
  assert.equal((await request('/api/auth/patient/guest', { method: 'POST', body: { phone: '' } })).status, 400, 'a guest request needs a number the crew can call');
  const guest = await request('/api/auth/patient/guest', { method: 'POST', body: { phone: '+919000000999' } });
  assert.equal(guest.status, 201, 'an emergency can be started without an account');
  const guestTrip = await request('/api/emergencies', { method: 'POST', token: guest.payload.token, body: { pickupLocation: { address: 'Guest gate', coords: { lat: 18, lng: 79.56 } }, details: { type: 'Accident' } } });
  assert.equal(guestTrip.status, 201, 'a guest can request an ambulance');
  assert.equal(guestTrip.payload.emergency.patient.phone, '+919000000999', 'the crew gets the guest phone number');
  assert.equal((await request('/api/emergencies/' + guestTrip.payload.emergency.id, { method: 'PATCH', token: guest.payload.token, body: { status: 'cancelled' } })).status, 200, 'a guest can cancel');
  assert.equal((await request('/api/patient/profile', { method: 'PATCH', token: guest.payload.token, body: { email: 'taken@example.test' } })).status, 400, 'a guest cannot claim an email address');
  assert.equal((await request('/api/auth/patient/login', { method: 'POST', body: { identifier: guest.payload.profile.id, password: 'undefined' } })).status, 401, 'nobody can sign in to a guest record');
  assert.ok((await fetch(baseUrl + '/patient')).url.endsWith('/patient/'), 'a portal address works without the last slash');
  assert.equal((await fetch(baseUrl + '/%zz')).status, 400, 'a malformed URL is rejected');
  assert.equal((await fetch(baseUrl + '/api/%zz')).status, 400, 'a malformed API URL is rejected');
  assert.equal((await request('/api/health')).status, 200, 'a malformed URL does not stop the server');
  assert.equal((await request('/api/auth/patient/login', { method: 'POST', body: { identifier: 'demo@mediroute.test', password: 'demo123' } })).status, 401, 'no pre-created patient account exists');
  assert.equal((await request('/api/auth/crew/login', { method: 'POST', body: { identifier: 'demo', password: 'demo123' } })).status, 401, 'no pre-created ambulance account exists');
  assert.equal((await request('/api/auth/hospital/login', { method: 'POST', body: { identifier: 'demo', password: 'demo123' } })).status, 401, 'no pre-created hospital account exists');

  const publicDirectory = await request('/api/hospitals/directory');
  assert.equal(publicDirectory.status, 200, 'hospital directory is public for registration/location search');
  assert.deepEqual(publicDirectory.payload.hospitals, [], 'public hospital directory is empty until a hospital creates an account');

  const weakHospital = hospitalRegistrationBody();
  weakHospital.password = 'short';
  assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: weakHospital })).status, 400, 'weak hospital password is rejected');
  const zeroLocation = hospitalRegistrationBody();
  zeroLocation.username = 'invalid-location'; zeroLocation.email = 'invalid-location@example.test';
  zeroLocation.latitude = 0; zeroLocation.longitude = 0;
  assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: zeroLocation })).status, 400, 'uninitialised zero hospital coordinates are rejected');
  const invalidCapacity = hospitalRegistrationBody();
  invalidCapacity.username = 'invalid-capacity'; invalidCapacity.email = 'invalid-capacity@example.test';
  invalidCapacity.availableBeds = 15;
  assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: invalidCapacity })).status, 400, 'inconsistent hospital capacity is rejected');
  const unconfirmedDirectoryPin = hospitalRegistrationBody();
  unconfirmedDirectoryPin.username = 'unconfirmed-pin'; unconfirmedDirectoryPin.email = 'unconfirmed-pin@example.test';
  unconfirmedDirectoryPin.locationSource = 'directory-reference';
  assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: unconfirmedDirectoryPin })).status, 400, 'approximate directory coordinates must be explicitly confirmed before registration');

  // Repeated incomplete submissions must not use up the successful-account
  // creation allowance (the old build blocked a shared IP after six attempts).
  for (let i = 0; i < 18; i++) {
    const invalidAttempt = { ...hospitalRegistrationBody(), username: `incomplete-${i}`, email: `incomplete-${i}@example.test`, latitude: 0, longitude: 0, directoryHospitalId: '' };
    assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: invalidAttempt })).status, 400, 'invalid hospital form does not create an account or consume an attempt');
  }
  const hospitalReg = await request('/api/auth/hospital/register', { method: 'POST', body: hospitalRegistrationBody() });
  assert.equal(hospitalReg.status, 201, `hospital registration succeeds: ${JSON.stringify(hospitalReg.payload)}`);
  const hospitalToken = hospitalReg.payload.token;
  const hospitalProfile = hospitalReg.payload.profile;
  assert.ok(hospitalToken, 'hospital receives an authenticated session');
  assert.equal(Object.hasOwn(hospitalProfile, 'passwordHash'), false, 'hospital password hash is not returned');
  assert.equal(hospitalProfile.verificationStatus, 'self_reported', 'new hospital is transparently marked self-reported');
  assert.equal(hospitalProfile.resources.categories.icu.available, 1, 'hospital registers its initial ICU availability');
  assert.equal(hospitalProfile.directoryReferenceId, null, 'new hospital registers independently without a pre-existing location reference');
  const directoryAfterRegister = await request('/api/hospitals/directory');
  assert.equal(directoryAfterRegister.payload.hospitals.length, 1, 'only the newly registered hospital appears in the directory');
  assert.equal(directoryAfterRegister.payload.hospitals[0].id, hospitalProfile.id, 'registered hospital is the only directory record');
  assert.equal((await request('/api/auth/hospital/login', { method: 'POST', body: { identifier: 'hanamkonda-care', password: 'HospitalPass!28' } })).status, 200, 'hospital can log in on another browser/device');
  assert.equal((await request('/api/auth/hospital/register', { method: 'POST', body: hospitalRegistrationBody() })).status, 409, 'duplicate hospital credentials are rejected');
  const hospitalSnapshot = await request('/api/snapshot', { token: hospitalToken });
  assert.equal(hospitalSnapshot.status, 200);
  assert.equal(hospitalSnapshot.payload.role, 'hospital', 'hospital receives its own role snapshot');
  assert.equal(hospitalSnapshot.payload.referrals.length, 0, 'new hospital starts with no incoming referrals');
  assert.equal(hospitalSnapshot.payload.admissions.length, 0, 'new hospital starts with no direct admissions');
  const atomicProfileUpdate = await request('/api/hospital/profile', { method: 'PATCH', token: hospitalToken, body: {
    ...hospitalRegistrationBody(), designation: 'Senior Hospital Administrator'
  } });
  assert.equal(atomicProfileUpdate.status, 200, 'hospital profile and resources can be updated through one atomic endpoint');
  assert.equal(atomicProfileUpdate.payload.profile.designation, 'Senior Hospital Administrator');
  assert.equal(atomicProfileUpdate.payload.profile.resources.categories.icu.available, 1, 'atomic profile update preserves current bed resource inventory');

  // A second connected hospital intentionally reports only the requested ICU
  // bed and no other requested capabilities. It must remain referral-eligible
  // as a partial match, while ranking below the more compatible first hospital.
  const partialHospitalBody = hospitalRegistrationBody();
  partialHospitalBody.hospitalName = 'Northside Community Hospital';
  partialHospitalBody.license = 'FIELD-TEST-REG-002';
  partialHospitalBody.phone = '+919000000111';
  partialHospitalBody.email = 'northside@example.test';
  partialHospitalBody.username = 'northside-care';
  partialHospitalBody.address = 'Second Test Road, Hanamkonda';
  partialHospitalBody.latitude = 18.0205;
  partialHospitalBody.longitude = 79.5725;
  partialHospitalBody.totalBeds = 10; partialHospitalBody.availableBeds = 8; partialHospitalBody.occupiedBeds = 2; partialHospitalBody.reservedBeds = 0;
  partialHospitalBody.icuBeds = 2; partialHospitalBody.availableIcuBeds = 2;
  partialHospitalBody.emergencyBeds = 0; partialHospitalBody.availableEmergencyBeds = 0;
  partialHospitalBody.traumaBeds = 0; partialHospitalBody.availableTraumaBeds = 0;
  partialHospitalBody.isolationBeds = 0; partialHospitalBody.availableIsolationBeds = 0;
  partialHospitalBody.specialties = []; partialHospitalBody.services = [];
  partialHospitalBody.equipment = []; partialHospitalBody.bloodGroups = [];
  partialHospitalBody.doctorDetails = ''; partialHospitalBody.otherEquipment = ''; partialHospitalBody.rareBloodGroups = '';
  const partialHospitalRegistration = await request('/api/auth/hospital/register', { method: 'POST', body: partialHospitalBody });
  assert.equal(partialHospitalRegistration.status, 201, `partially compatible hospital registers: ${JSON.stringify(partialHospitalRegistration.payload)}`);
  const partialHospitalToken = partialHospitalRegistration.payload.token;
  const partialHospitalProfile = partialHospitalRegistration.payload.profile;
  const directoryAfterSecondRegister = await request('/api/hospitals/directory');
  assert.equal(directoryAfterSecondRegister.payload.hospitals.length, 2, 'only the two newly registered hospitals appear in the directory');

  for (const record of directoryAfterSecondRegister.payload.hospitals) assert.equal(Object.hasOwn(record, 'resources'), false, 'public directory never exposes hospital resources');

  const patient1Token = await registerPatient('patient.one@example.test', 'Patient One');
  const patient2Token = await registerPatient('patient.two@example.test', 'Patient Two');
  const crew1Token = await registerCrew('CREW-001', 'crew.one@example.test', 'AMB-001');
  const crew2Token = await registerCrew('CREW-002', 'crew.two@example.test', 'AMB-002');
  assert.equal((await request('/api/snapshot')).status, 401, 'private snapshots require authentication');
  assert.equal((await request('/api/hospitals/match', { method: 'POST', token: patient1Token, body: { patientAssessment: patientAssessment() } })).status, 404, 'patient role cannot use crew-only matching endpoint');

  const pickup1 = { lat: 17.3860, lng: 78.4860 };
  const pickup2 = { lat: 17.3880, lng: 78.4880 };
  const emergency1Result = await createPatientEmergency(patient1Token, 'Patient One', pickup1);
  const emergency2Result = await createPatientEmergency(patient2Token, 'Patient Two', pickup2);
  assert.equal(emergency1Result.status, 201, 'patient one can submit a pickup request');
  assert.equal(emergency2Result.status, 201, 'patient two can submit a pickup request');
  const emergency1 = emergency1Result.payload.emergency;
  const emergency2 = emergency2Result.payload.emergency;
  assert.equal(emergency1.status, 'searching', 'request waits for an eligible crew');
  assert.equal(emergency2.status, 'searching', 'second request waits for an eligible crew');
  assert.equal((await createPatientEmergency(patient1Token, 'Patient One duplicate', pickup1)).status, 400, 'one patient cannot open overlapping active requests');

  assert.equal((await request('/api/crew/status', { method: 'PATCH', token: crew1Token, body: { status: 'available' } })).status, 200, 'first crew can become available');
  const badZero = await request('/api/crew/location', { method: 'POST', token: crew1Token, body: gps(0, 0) });
  assert.equal(badZero.status, 400, 'uninitialised zero crew coordinates are rejected');
  const missingTimestamp = { lat: 17.385, lng: 78.486, accuracy: 15, source: 'device' };
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew1Token, body: missingTimestamp })).status, 400, 'crew location updates must carry the actual GPS fix timestamp');
  const stale = { ...gps(17.385, 78.486), at: new Date(Date.now() - 60000).toISOString() };
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew1Token, body: stale })).status, 400, 'stale GPS fixes are rejected');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew1Token, body: gps(17.385, 78.486, 600) })).status, 400, 'GPS fixes worse than 500 metres are rejected');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew1Token, body: gps(18.0075, 79.5654) })).status, 200, 'distant crew can publish GPS');
  assert.equal((await request('/api/snapshot', { token: patient1Token })).payload.emergencies[0].status, 'searching', 'a crew more than 100 km away is not dispatched');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew1Token, body: gps(17.3825, 78.486) })).status, 200, 'fresh device GPS is accepted');
  const patientAfterDispatch = await request('/api/snapshot', { token: patient1Token });
  assert.equal(patientAfterDispatch.payload.emergencies[0].status, 'assigned', 'oldest queued request is assigned when an eligible crew publishes GPS');
  assert.equal(patientAfterDispatch.payload.emergencies[0].assignment.crewId, 'CREW-001', 'correct crew is assigned');
  assert.equal(patientAfterDispatch.payload.emergencies[0].route.etaMinutes, null, 'server does not invent a road ETA from straight-line distance');

  const assignedCrewSnapshot = await request('/api/snapshot', { token: crew1Token });
  assert.equal(assignedCrewSnapshot.payload.emergencies[0].pickupLocation.coords.lat, pickup1.lat, 'crew snapshot includes exact patient pickup latitude');
  assert.equal(assignedCrewSnapshot.payload.emergencies[0].pickupLocation.coords.lng, pickup1.lng, 'crew snapshot includes exact patient pickup longitude');
  assert.equal(assignedCrewSnapshot.payload.emergencies[0].pickupLocation.address, 'Patient One confirmed pickup', 'crew snapshot includes confirmed pickup address');
  assert.equal((await request(`/api/emergencies/${emergency1.id}`, { method: 'PATCH', token: crew1Token, body: { status: 'at_pickup' } })).status, 400, 'crew cannot confirm arrival while away from pickup');

  assert.equal((await request('/api/crew/status', { method: 'PATCH', token: crew2Token, body: { status: 'available' } })).status, 200, 'second crew can become available');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crew2Token, body: gps(17.387, 78.488) })).status, 200, 'second crew publishes a fresh location');
  const patient2AfterDispatch = await request('/api/snapshot', { token: patient2Token });
  assert.equal(patient2AfterDispatch.payload.emergencies[0].status, 'assigned', 'second queued request is assigned to second crew');
  assert.equal(patient2AfterDispatch.payload.emergencies[0].assignment.crewId, 'CREW-002');

  await takeCrewToPickup(crew1Token, emergency1.id, pickup1, { lat: 17.3855, lng: 78.4860 });
  await takeCrewToPickup(crew2Token, emergency2.id, pickup2, { lat: 17.3875, lng: 78.4880 });

  const hospitalMatches = await request('/api/hospitals/match', { method: 'POST', token: crew1Token, body: { patientAssessment: patientAssessment(), origin: pickup1 } });
  assert.equal(hospitalMatches.status, 200, 'crew can request server-authoritative registered hospital matching');
  const matchedHospital = hospitalMatches.payload.hospitals.find(h => h.id === hospitalProfile.id);
  assert.ok(matchedHospital, 'registered hospital is included in matching results');
  assert.equal(matchedHospital.canReceiveReferrals, true, 'hospital matches reported ICU, oxygen, specialty, emergency and blood resources');
  assert.deepEqual(matchedHospital.match.missing, [], 'matching reports no missing requirements');
  assert.ok(matchedHospital.resourcesUpdatedAt, 'matching response includes resource freshness timestamp');
  const partialRankedHospital = hospitalMatches.payload.hospitals.find(h => h.id === partialHospitalProfile.id);
  assert.ok(partialRankedHospital, 'partially compatible connected hospital appears in matching results');
  assert.equal(partialRankedHospital.canReceiveReferrals, true, 'partial compatibility does not disable referral sending to an operational connected hospital');
  assert.ok(partialRankedHospital.match.score < matchedHospital.match.score, 'hospital with fewer reported capabilities receives a lower compatibility score');
  assert.ok(hospitalMatches.payload.hospitals.findIndex(h => h.id === hospitalProfile.id) < hospitalMatches.payload.hospitals.findIndex(h => h.id === partialHospitalProfile.id), 'matching list ranks higher compatibility before proximity');
  assert.equal((await request('/api/hospitals/match', { method: 'POST', token: crew1Token, body: { patientAssessment: patientAssessment(), origin: pickup1 } })).status, 200);

  // Needs use the exact labels offered by the crew form, and an ICU need implies an ICU bed.
  const formNeeds = await request('/api/hospitals/match', { method: 'POST', token: crew1Token, body: { patientAssessment: { needs: ['ICU bed', 'Emergency/Casualty', 'Neurology', 'Glucometer'], bedType: '' }, origin: pickup1 } });
  const formMatch = formNeeds.payload.hospitals.find(h => h.id === hospitalProfile.id).match;
  assert.equal(formMatch.bedCategory, 'icu', 'an ICU bed need is matched against ICU capacity');
  assert.equal(formMatch.totalRequirements, 4, 'every need selected on the crew form is counted');
  assert.equal(formMatch.matchedCount, 2, 'only the reported ICU bed and emergency department match');

  // Make sure a hospital that is not accepting cannot be chosen for referral.
  assert.equal((await request('/api/hospital/status', { method: 'PATCH', token: hospitalToken, body: { status: 'not_accepting' } })).status, 200, 'hospital can switch to not accepting');
  const closedMatch = await request('/api/hospitals/match', { method: 'POST', token: crew1Token, body: { patientAssessment: patientAssessment(), origin: pickup1 } });
  assert.equal(closedMatch.payload.hospitals.find(h => h.id === hospitalProfile.id).canReceiveReferrals, false, 'not-accepting hospital is not referral-eligible');
  assert.equal((await request('/api/hospital/status', { method: 'PATCH', token: hospitalToken, body: { status: 'accepting' } })).status, 200, 'hospital can reopen referrals');

  const hospital = { id: hospitalProfile.id, lat: hospitalProfile.lat, lng: hospitalProfile.lng };
  // Run the same shared browser API client used by the hospital page in a
  // minimal browser-like context. It must poll the authenticated hospital
  // snapshot and receive a newly-created referral without a page reload.
  const browserStorage = new Map([
    ['mediroute.session.token', hospitalToken],
    ['mediroute.session.role', 'hospital']
  ]);
  const browserWindow = {
    sessionStorage: {
      getItem: key => browserStorage.get(key) || null,
      setItem: (key, value) => browserStorage.set(key, String(value)),
      removeItem: key => browserStorage.delete(key)
    },
    setTimeout, clearTimeout
  };
  const sharedClientSource = fs.readFileSync(path.join(root, 'shared-sync.js'), 'utf8');
  vm.runInNewContext(sharedClientSource, {
    window: browserWindow,
    fetch: (url, options) => fetch(new URL(url, baseUrl), options),
    setTimeout, clearTimeout, console
  });
  let polledHospitalSnapshot = null;
  const stopHospitalPolling = browserWindow.MediRouteSync.startPolling(data => {
    if (data?.role === 'hospital') polledHospitalSnapshot = data;
  }, 700);
  await sleep(100);

  const referral1Result = await sendReferral(crew1Token, emergency1.id, hospital);
  const referral2Result = await sendReferral(crew2Token, emergency2.id, hospital);
  assert.equal(referral1Result.status, 201, `first referral is created: ${JSON.stringify(referral1Result.payload)}`);
  assert.equal(referral2Result.status, 201, `second referral is created while one ICU bed remains: ${JSON.stringify(referral2Result.payload)}`);
  assert.equal(referral1Result.payload.emergency.status, 'awaiting_hospital', 'patient journey waits for hospital response');
  const pendingPatientView = await request('/api/snapshot', { token: patient1Token });
  const pendingPatientEmergency = pendingPatientView.payload.emergencies.find(e => e.id === emergency1.id);
  assert.equal(pendingPatientEmergency.status, 'awaiting_hospital', 'patient portal receives the ambulance referral status');
  assert.equal(pendingPatientEmergency.hospitalReferral.status, 'pending', 'patient portal sees that the selected hospital has not responded yet');
  const pendingCrewView = await request('/api/snapshot', { token: crew1Token });
  assert.equal(pendingCrewView.payload.emergencies[0].status, 'awaiting_hospital', 'ambulance portal remains in waiting state while hospital reviews');
  const referral1 = referral1Result.payload.referral;
  const referral2 = referral2Result.payload.referral;
  const incomingSnapshot = await request('/api/snapshot', { token: hospitalToken });
  assert.equal(incomingSnapshot.payload.referrals.length, 2, 'hospital receives both incoming referrals in its own dashboard snapshot');
  const livePollDeadline = Date.now() + 2500;
  while (Date.now() < livePollDeadline && !(polledHospitalSnapshot?.referrals || []).some(r => r.id === referral1Result.payload.referral.id)) await sleep(100);
  assert.ok((polledHospitalSnapshot?.referrals || []).some(r => r.id === referral1Result.payload.referral.id && r.status === 'pending'), 'already-signed-in hospital API client receives new ambulance referrals through automatic polling without reloading');
  stopHospitalPolling();
  assert.ok(incomingSnapshot.payload.referrals.some(r => r.id === referral1.id && r.status === 'pending'), 'hospital snapshot identifies the pending request');
  const hospitalIncomingForPatient = incomingSnapshot.payload.referrals.find(r => r.id === referral1.id);
  assert.equal(hospitalIncomingForPatient.emergency.patient.name, 'Patient One', 'hospital receives the correct patient identity for its referral');
  assert.equal(hospitalIncomingForPatient.emergency.pickupLocation.address, 'Patient One confirmed pickup', 'hospital receives the confirmed patient pickup address');
  assert.equal(hospitalIncomingForPatient.emergency.patientAssessment.bedType, 'ICU bed', 'hospital receives the ambulance patient assessment');

  // Two pending referrals compete for one ICU bed. Serialized server mutation
  // must reserve the resource for at most one referral.
  const acceptResults = await Promise.all([
    request(`/api/hospital/referrals/${referral1.id}/respond`, { method: 'POST', token: hospitalToken, body: { decision: 'accepted' } }),
    request(`/api/hospital/referrals/${referral2.id}/respond`, { method: 'POST', token: hospitalToken, body: { decision: 'accepted' } })
  ]);
  const accepted = acceptResults.filter(r => r.status === 200);
  const rejectedForCapacity = acceptResults.filter(r => r.status === 400);
  assert.equal(accepted.length, 1, 'only one competing referral can reserve the final ICU bed');
  assert.equal(rejectedForCapacity.length, 1, 'the other referral is rejected when live capacity is exhausted');
  const acceptedReferral = accepted[0].payload.referral;
  const unacceptedReferralId = acceptedReferral.id === referral1.id ? referral2.id : referral1.id;
  assert.equal(acceptedReferral.status, 'accepted');
  assert.equal(accepted[0].payload.emergency.status, 'enroute', 'hospital acceptance starts the hospital leg');
  const acceptedPatientToken = acceptedReferral.id === referral1.id ? patient1Token : patient2Token;
  const acceptedCrewToken = acceptedReferral.id === referral1.id ? crew1Token : crew2Token;
  const patientAfterAcceptance = await request('/api/snapshot', { token: acceptedPatientToken });
  const acceptedPatientEmergency = patientAfterAcceptance.payload.emergencies.find(e => e.id === acceptedReferral.emergencyId);
  assert.equal(acceptedPatientEmergency.status, 'enroute', 'patient portal sees the hospital-accepted hospital journey');
  assert.equal(acceptedPatientEmergency.hospitalReferral.status, 'accepted', 'patient portal sees the hospital acceptance state');
  assert.equal(acceptedPatientEmergency.destination.hospitalName, hospitalProfile.hospitalName, 'patient portal receives the selected hospital destination');
  const crewAfterAcceptance = await request('/api/snapshot', { token: acceptedCrewToken });
  assert.equal(crewAfterAcceptance.payload.emergencies[0].status, 'enroute', 'ambulance portal sees hospital acceptance and starts the hospital leg');
  assert.equal(crewAfterAcceptance.payload.emergencies[0].destination.hospitalId, hospitalProfile.id, 'ambulance portal receives the accepted hospital account ID');
  assert.equal(acceptedReferral.resourceReservation.beds, 1, 'accepted patient has a single bed reservation');
  const moveHospitalDuringReferral = await request('/api/hospital/profile', { method: 'PATCH', token: hospitalToken, body: {
    ...hospitalRegistrationBody(), latitude: hospitalProfile.lat + 0.01, longitude: hospitalProfile.lng + 0.01
  } });
  assert.equal(moveHospitalDuringReferral.status, 400, 'hospital location cannot change while an incoming referral is active');

  const afterReserveSnapshot = await request('/api/snapshot', { token: hospitalToken });
  const afterReserveResources = afterReserveSnapshot.payload.profile.resources;
  assert.equal(afterReserveResources.categories.icu.available, 0, 'ICU availability decrements immediately when accepted');
  assert.equal(afterReserveResources.categories.icu.reserved, 1, 'ICU bed is marked reserved while ambulance is en route');
  assert.equal(afterReserveResources.availableBeds, 7, 'hospital-wide availability decrements with the category');
  assert.equal(afterReserveResources.reservedBeds, 1, 'hospital-wide reserved count increments');
  assert.equal(afterReserveResources.equipment.find(x => x.name === 'Oxygen Units').reserved, 1, 'required oxygen unit is reserved');
  assert.equal(afterReserveResources.bloodGroups.find(x => x.group === 'O+').reserved, 1, 'requested blood unit is reserved');
  const stillPendingReferral = afterReserveSnapshot.payload.referrals.find(ref => ref.id === unacceptedReferralId);
  assert.equal(stillPendingReferral.match.bedAvailable, false, 'pending referral matching is recalculated from current inventory after another request reserves the last ICU bed');

  // A hospital resource edit must not be able to erase server-managed
  // occupied/reserved allocations. It may mark equipment out of service for
  // future matches without stealing a unit already reserved for this patient.
  const unsafeResourceEdit = await request('/api/hospital/resources', { method: 'PATCH', token: hospitalToken, body: {
    totalBeds: 10, availableBeds: 7, occupiedBeds: 0, reservedBeds: 0,
    icuBeds: 1, availableIcuBeds: 0,
    emergencyBeds: 1, availableEmergencyBeds: 1,
    traumaBeds: 0, availableTraumaBeds: 0,
    isolationBeds: 0, availableIsolationBeds: 0,
    specialties: ['Trauma Care'], services: ['Emergency Department'],
    equipment: ['Oxygen Units', 'Patient Monitors'], 'equipmentQty_Oxygen Units': 2, 'equipmentOperational_Oxygen Units': 'false',
    'equipmentQty_Patient Monitors': 2, 'equipmentOperational_Patient Monitors': 'true',
    bloodGroups: ['O+'], 'bloodUnits_O+': 2
  } });
  assert.equal(unsafeResourceEdit.status, 200, 'hospital can update resource condition during an active referral');
  assert.equal(unsafeResourceEdit.payload.profile.resources.reservedBeds, 1, 'resource edit cannot erase the active bed reservation');
  assert.equal(unsafeResourceEdit.payload.profile.resources.occupiedBeds, 2, 'resource edit cannot erase existing occupied beds');
  assert.equal(unsafeResourceEdit.payload.profile.resources.categories.icu.reserved, 1, 'category-level reservation remains protected');
  assert.equal(unsafeResourceEdit.payload.profile.resources.equipment.find(x => x.name === 'Oxygen Units').reserved, 1, 'equipment reservation remains protected');
  assert.equal(unsafeResourceEdit.payload.profile.resources.equipment.find(x => x.name === 'Oxygen Units').operational, false, 'hospital can mark equipment out of service for new matching');

  // Decline the competing referral; it must release the emergency back to the
  // crew's destination-selection stage without affecting the accepted patient.
  const declined = await request(`/api/hospital/referrals/${unacceptedReferralId}/respond`, { method: 'POST', token: hospitalToken, body: { decision: 'declined', reason: 'No remaining ICU capacity.' } });
  assert.equal(declined.status, 200, 'hospital can decline the request without capacity');
  assert.equal(declined.payload.referral.status, 'declined');
  const unacceptedEmergencyId = declined.payload.referral.emergencyId;
  assert.equal(declined.payload.emergency.status, 'pickedup', 'decline returns the crew to hospital selection');

  // Complete the declined patient's journey using the public map fallback.
  const crewForDeclined = acceptedReferral.id === referral1.id ? crew2Token : crew1Token;
  const afterDeclineMatches = await request('/api/hospitals/match', { method: 'POST', token: crewForDeclined, body: {
    patientAssessment: patientAssessment(), origin: pickup2, emergencyId: unacceptedEmergencyId
  } });
  assert.equal(afterDeclineMatches.status, 200, 'crew can refresh matches for the declined emergency');
  assert.equal(afterDeclineMatches.payload.hospitals.some(h => h.id === hospitalProfile.id), false, 'a hospital that declined this emergency is excluded from its refreshed shortlist');
  const alternativeAfterDecline = afterDeclineMatches.payload.hospitals.find(h => h.id === partialHospitalProfile.id);
  assert.ok(alternativeAfterDecline?.canReceiveReferrals, 'another operational partial-match hospital remains selectable after the decline');
  const externalHospital = { lat: 18.011, lng: 79.571 };
  const externalJourney = await request(`/api/emergencies/${unacceptedEmergencyId}`, { method: 'PATCH', token: crewForDeclined, body: {
    status: 'enroute', destination: { hospitalId: '', hospitalName: 'External District Hospital', name: 'External District Hospital', address: 'External District Road', coords: externalHospital },
    route: { distanceKm: 3.1, etaMinutes: 9, source: 'integration test external route', geometry: [[18.0,79.56],[18.011,79.571]] }
  } });
  assert.equal(externalJourney.status, 200, 'crew can choose an external fallback after hospital decline');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crewForDeclined, body: gps(externalHospital.lat, externalHospital.lng) })).status, 200);
  assert.equal((await request(`/api/emergencies/${unacceptedEmergencyId}`, { method: 'PATCH', token: crewForDeclined, body: { status: 'arrived' } })).status, 200, 'external destination arrival is geofenced');
  assert.equal((await request(`/api/emergencies/${unacceptedEmergencyId}`, { method: 'PATCH', token: crewForDeclined, body: { status: 'completed' } })).status, 200, 'external fallback preserves the existing one-sided handover path');

  // For the accepted referral, verify the hospital's tracking snapshot includes
  // the ambulance route geometry and live device position.
  const crewForAccepted = acceptedReferral.id === referral1.id ? crew1Token : crew2Token;
  const patientForAccepted = acceptedReferral.id === referral1.id ? patient1Token : patient2Token;
  const acceptedEmergencyId = acceptedReferral.emergencyId;
  const hospitalPoint = { lat: hospital.lat, lng: hospital.lng };
  assert.equal((await request('/api/crew/location', { method: 'POST', token: crewForAccepted, body: gps(hospitalPoint.lat, hospitalPoint.lng) })).status, 200, 'crew publishes fresh GPS at the registered hospital');
  const arrivedAtHospital = await request(`/api/emergencies/${acceptedEmergencyId}`, { method: 'PATCH', token: crewForAccepted, body: { status: 'arrived' } });
  assert.equal(arrivedAtHospital.status, 200, 'hospital arrival passes the server GPS geofence');
  assert.equal(arrivedAtHospital.payload.emergency.status, 'arrived');
  const hospitalAtArrival = await request('/api/snapshot', { token: hospitalToken });
  const arrivingReferral = hospitalAtArrival.payload.referrals.find(r => r.id === acceptedReferral.id);
  assert.equal(arrivingReferral.status, 'arrived', 'hospital sees the arrival status');
  assert.equal(arrivingReferral.emergency.ambulanceLocation.lat, hospitalPoint.lat, 'hospital sees the latest ambulance latitude');
  assert.ok(arrivingReferral.emergency.route.geometry.length >= 2, 'hospital snapshot carries route geometry');
  const patientAtHospital = await request('/api/snapshot', { token: patientForAccepted });
  const patientArrivedEmergency = patientAtHospital.payload.emergencies.find(e => e.id === acceptedEmergencyId);
  assert.equal(patientArrivedEmergency.status, 'arrived', 'patient portal receives hospital-arrival status');
  assert.equal(patientArrivedEmergency.ambulanceLocation.lat, hospitalPoint.lat, 'patient portal sees the current ambulance latitude');
  assert.equal(patientArrivedEmergency.destination.hospitalName, hospitalProfile.hospitalName, 'patient portal retains the hospital destination during arrival');
  const crewAtHospital = await request('/api/snapshot', { token: crewForAccepted });
  assert.equal(crewAtHospital.payload.emergencies[0].status, 'arrived', 'ambulance portal receives server-confirmed hospital arrival');
  assert.equal(crewAtHospital.payload.emergencies[0].hospitalReferral.status, 'arrived', 'ambulance portal sees that the receiving hospital has been notified');

  const invalidBloodReceipt = await request(`/api/hospital/referrals/${acceptedReferral.id}/receive`, { method: 'POST', token: hospitalToken, body: { bloodUsed: { 'O+': 9 } } });
  assert.equal(invalidBloodReceipt.status, 400, 'hospital cannot record more blood use than the reservation');
  const received = await request(`/api/hospital/referrals/${acceptedReferral.id}/receive`, { method: 'POST', token: hospitalToken, body: { bloodUsed: { 'O+': 1 } } });
  assert.equal(received.status, 200, `hospital confirms receipt: ${JSON.stringify(received.payload)}`);
  assert.equal(received.payload.referral.status, 'received', 'hospital receipt is recorded after GPS-confirmed arrival');
  assert.equal(received.payload.emergency.handover.hospitalConfirmed, true, 'hospital confirmation is stored as one handover party');
  assert.equal(received.payload.completed, false, 'journey stays active until the crew also confirms handover');
  const patientAfterReceipt = await request('/api/snapshot', { token: patientForAccepted });
  const patientReceiptEmergency = patientAfterReceipt.payload.emergencies.find(e => e.id === acceptedEmergencyId);
  assert.equal(patientReceiptEmergency.handover.hospitalConfirmed, true, 'patient portal sees the hospital receipt acknowledgement');
  assert.equal(patientReceiptEmergency.hospitalReferral.status, 'received', 'patient portal referral card changes to received even though the journey remains arrived');
  const crewAfterReceipt = await request('/api/snapshot', { token: crewForAccepted });
  assert.equal(crewAfterReceipt.payload.emergencies[0].handover.hospitalConfirmed, true, 'ambulance portal sees the hospital receipt acknowledgement');
  assert.equal(crewAfterReceipt.payload.emergencies[0].hospitalReferral.status, 'received', 'ambulance portal sees the same received state before adding its own handover acknowledgement');
  const afterReceipt = received.payload.hospital.resources;
  assert.equal(afterReceipt.categories.icu.occupied, 1, 'reserved ICU bed moves to occupied on hospital receipt');
  assert.equal(afterReceipt.categories.icu.reserved, 0, 'ICU reservation is cleared on receipt');
  assert.equal(afterReceipt.equipment.find(x => x.name === 'Oxygen Units').inUse, 1, 'reserved reusable equipment moves to in-use');
  assert.equal(afterReceipt.bloodGroups.find(x => x.group === 'O+').units, 1, 'used blood unit is consumed from inventory');
  assert.equal(afterReceipt.bloodGroups.find(x => x.group === 'O+').available, 1, 'unused blood unit remains available');

  const crewHandover = await request(`/api/emergencies/${acceptedEmergencyId}`, { method: 'PATCH', token: crewForAccepted, body: { status: 'completed' } });
  assert.equal(crewHandover.status, 200, 'crew confirms the second handover acknowledgement');
  assert.equal(crewHandover.payload.emergency.status, 'completed', 'journey completes only after both parties acknowledge');
  assert.equal((await request(`/api/emergencies/${acceptedEmergencyId}`, { method: 'PATCH', token: crewForAccepted, body: { status: 'completed' } })).status, 200, 'confirming a closed journey again is harmless');
  assert.equal((await request(`/api/emergencies/${acceptedEmergencyId}`, { method: 'PATCH', token: crewForAccepted, body: { patientAssessment: { symptoms: 'changed later' } } })).status, 400, 'a closed journey cannot be edited');
  const patientAfterHandover = await request('/api/snapshot', { token: patientForAccepted });
  assert.ok(patientAfterHandover.payload.emergencies.some(e => e.id === acceptedEmergencyId && e.status === 'completed'), 'patient sees completed journey in history');
  const crewAfterHandover = await request('/api/snapshot', { token: crewForAccepted });
  assert.equal(crewAfterHandover.payload.profile.status, 'available', 'crew is released after both handover acknowledgements');
  assert.equal(crewAfterHandover.payload.profile.activeEmergencyId, null, 'active emergency is cleared');
  assert.equal(crewAfterHandover.payload.profile.trips, 1, 'completed trip count increments');

  const discharge = await request(`/api/hospital/referrals/${acceptedReferral.id}/discharge`, { method: 'POST', token: hospitalToken, body: {} });
  assert.equal(discharge.status, 200, 'hospital can discharge a received case');
  assert.equal(discharge.payload.referral.status, 'discharged', 'discharge is recorded');
  assert.equal(discharge.payload.hospital.resources.categories.icu.available, 1, 'discharge releases the occupied bed');
  assert.equal(discharge.payload.hospital.resources.categories.icu.occupied, 0, 'discharged patient is no longer counted as occupying the bed');
  assert.equal(discharge.payload.hospital.resources.equipment.find(x => x.name === 'Oxygen Units').inUse, 0, 'discharge releases reusable equipment');
  assert.equal(discharge.payload.hospital.resources.bloodGroups.find(x => x.group === 'O+').units, 1, 'consumed blood is not incorrectly restored on discharge');

  // Direct walk-in patients must also update the same hospital inventory used
  // by future MediRoute matching, even without an ambulance referral.
  const walkIn = await request('/api/hospital/admissions', { method: 'POST', token: hospitalToken, body: {
    caseReference: 'WALKIN-001', bedCategory: 'general', equipment: [{ name: 'Patient Monitors', quantity: 2 }], bloodUsed: { 'O+': 1 }
  } });
  assert.equal(walkIn.status, 201, `hospital can record a direct walk-in admission: ${JSON.stringify(walkIn.payload)}`);
  assert.equal(walkIn.payload.admission.status, 'admitted');
  assert.equal(walkIn.payload.hospital.resources.availableBeds, 7, 'walk-in admission decrements hospital-wide bed availability');
  assert.equal(walkIn.payload.hospital.resources.occupiedBeds, 3, 'walk-in admission increments hospital-wide occupancy');
  assert.equal(walkIn.payload.hospital.resources.categories.general.available, 5, 'walk-in admission decrements the selected bed category');
  assert.equal(walkIn.payload.hospital.resources.equipment.find(x => x.name === 'Patient Monitors').inUse, 2, 'walk-in admission allocates the requested number of reusable equipment units');
  assert.equal(walkIn.payload.hospital.resources.equipment.find(x => x.name === 'Patient Monitors').available, 0);
  assert.equal(walkIn.payload.hospital.resources.bloodGroups.find(x => x.group === 'O+').units, 0, 'blood used for a walk-in is consumed immediately');
  const hospitalWithWalkIn = await request('/api/snapshot', { token: hospitalToken });
  assert.ok(hospitalWithWalkIn.payload.admissions.some(a => a.id === walkIn.payload.admission.id), 'walk-in admission appears in the hospital dashboard snapshot');
  const matchAfterWalkIn = await request('/api/hospitals/match', { method: 'POST', token: crewForAccepted, body: { patientAssessment: patientAssessment(), origin: hospitalPoint } });
  const noLongerAvailable = matchAfterWalkIn.payload.hospitals.find(h => h.id === hospitalProfile.id);
  assert.equal(noLongerAvailable.canReceiveReferrals, true, 'operational hospital remains request-eligible when some non-bed resources are unavailable');
  assert.ok(noLongerAvailable.match.missing.some(x => /blood group/i.test(x)), 'ambulance matching explains that the required blood is unavailable');
  assert.ok(noLongerAvailable.match.missing.some(x => /oxygen/i.test(x)), 'ambulance matching explains that reported equipment is unavailable');
  const unavailableEquipmentAdmission = await request('/api/hospital/admissions', { method: 'POST', token: hospitalToken, body: {
    caseReference: 'WALKIN-002', bedCategory: 'general', equipment: ['Oxygen Units']
  } });
  assert.equal(unavailableEquipmentAdmission.status, 400, 'out-of-service equipment blocks an admission allocation');
  assert.equal((await request('/api/snapshot', { token: hospitalToken })).payload.profile.resources.availableBeds, 7, 'rejected admission leaves bed inventory unchanged');
  const directDischarge = await request(`/api/hospital/admissions/${walkIn.payload.admission.id}/discharge`, { method: 'POST', token: hospitalToken, body: {} });
  assert.equal(directDischarge.status, 200, 'hospital can discharge a direct walk-in admission');
  assert.equal(directDischarge.payload.hospital.resources.availableBeds, 8, 'direct discharge restores available bed capacity');
  assert.equal(directDischarge.payload.hospital.resources.occupiedBeds, 2, 'direct discharge decrements occupancy');
  assert.equal(directDischarge.payload.hospital.resources.equipment.find(x => x.name === 'Patient Monitors').available, 2, 'direct discharge releases all allocated equipment units');
  assert.equal(directDischarge.payload.hospital.resources.bloodGroups.find(x => x.group === 'O+').units, 0, 'blood used for a walk-in is not restored on discharge');
  assert.equal((await request(`/api/hospital/admissions/${walkIn.payload.admission.id}/discharge`, { method: 'POST', token: hospitalToken, body: {} })).status, 400, 'direct admission cannot be discharged twice');

  // Same patient can request again after completion; the completed record stays
  // in history and the now-available crew can receive the next request.
  const newPickup = { lat: hospitalPoint.lat, lng: hospitalPoint.lng };
  const nextPatientToken = patientForAccepted;
  const nextRequest = await createPatientEmergency(nextPatientToken, 'Next journey', newPickup);
  assert.equal(nextRequest.status, 201, 'patient can create a new request after completion');
  assert.equal(nextRequest.payload.emergency.status, 'assigned', 'released crew can receive the next request using its recent GPS');
  const historySnapshot = await request('/api/snapshot', { token: nextPatientToken });
  assert.ok(historySnapshot.payload.emergencies.some(e => e.id === acceptedEmergencyId && e.status === 'completed'), 'completed history remains after a new request');
  assert.ok(historySnapshot.payload.emergencies.some(e => e.id === nextRequest.payload.emergency.id && !['completed','cancelled'].includes(e.status)), 'new active request appears separately from history');

  // Exercise the opposite handover order: the crew confirms first, the journey
  // must remain active until the hospital confirms receipt. Both external
  // portals must then observe the same completed state and crew release.
  const nextCrewId = nextRequest.payload.emergency.assignment?.crewId;
  const nextCrewToken = nextCrewId === 'CREW-001' ? crew1Token : nextCrewId === 'CREW-002' ? crew2Token : null;
  assert.ok(nextCrewToken, 'the next patient request is assigned to a known available crew');
  const nextEmergencyId = nextRequest.payload.emergency.id;
  await takeCrewToPickup(nextCrewToken, nextEmergencyId, newPickup, hospitalPoint);
  const noBloodAssessment = { ...patientAssessment(), needs: [], bloodGroups: [], bloodUnitsRequired: 0, bloodRequired: false };
  // Simulate a road-routing outage: a connected hospital referral must still
  // reach the hospital; route and ETA remain explicitly unavailable until the
  // ambulance can calculate a fresh road route after acceptance.
  const nextReferralResult = await sendReferral(nextCrewToken, nextEmergencyId, hospital, noBloodAssessment, null);
  assert.equal(nextReferralResult.status, 201, 'ambulance crew can send a real hospital referral when OSRM route geometry is unavailable');
  const nextReferralId = nextReferralResult.payload.referral.id;
  const routeUnavailableHospitalSnapshot = await request('/api/snapshot', { token: hospitalToken });
  const routeUnavailableIncoming = routeUnavailableHospitalSnapshot.payload.referrals.find(r => r.id === nextReferralId);
  assert.ok(routeUnavailableIncoming && routeUnavailableIncoming.status === 'pending', 'hospital dashboard receives a route-independent referral while road routing is unavailable');
  assert.equal(routeUnavailableIncoming.emergency.route?.etaMinutes, null, 'ETA remains unavailable when the router has not returned a route');
  assert.equal(routeUnavailableIncoming.emergency.route?.distanceKm, null, 'road distance remains unavailable when the router has not returned a route');
  assert.ok(!routeUnavailableIncoming.emergency.route?.geometry, 'road geometry remains absent rather than fabricated when the router is unavailable');
  assert.equal((await request(`/api/hospital/referrals/${nextReferralId}/respond`, { method: 'POST', token: hospitalToken, body: { decision: 'accepted' } })).status, 200, 'hospital can accept a referral even when the initial route estimate is unavailable');
  const patientOnSecondHospitalLeg = await request('/api/snapshot', { token: nextPatientToken });
  assert.equal(patientOnSecondHospitalLeg.payload.emergencies[0].status, 'enroute', 'patient portal sees the second accepted hospital journey');
  const crewOnSecondHospitalLeg = await request('/api/snapshot', { token: nextCrewToken });
  assert.equal(crewOnSecondHospitalLeg.payload.emergencies[0].status, 'enroute', 'ambulance portal sees the second hospital acceptance');
  assert.equal((await request('/api/crew/location', { method: 'POST', token: nextCrewToken, body: gps(hospitalPoint.lat, hospitalPoint.lng) })).status, 200, 'crew publishes a fresh hospital-arrival location for the second journey');
  assert.equal((await request(`/api/emergencies/${nextEmergencyId}`, { method: 'PATCH', token: nextCrewToken, body: { status: 'arrived' } })).status, 200, 'crew confirms second hospital arrival using its live GPS');
  const crewFirstHandover = await request(`/api/emergencies/${nextEmergencyId}`, { method: 'PATCH', token: nextCrewToken, body: { status: 'completed' } });
  assert.equal(crewFirstHandover.status, 200, 'crew can confirm its side of handover before hospital receipt');
  assert.equal(crewFirstHandover.payload.emergency.status, 'arrived', 'journey remains open until hospital confirms receipt');
  assert.equal(crewFirstHandover.payload.emergency.handover.crewConfirmed, true, 'crew-first acknowledgement is persisted');
  assert.equal(crewFirstHandover.payload.emergency.handover.hospitalConfirmed, false, 'hospital acknowledgement remains outstanding');
  const patientWaitingForReceipt = await request('/api/snapshot', { token: nextPatientToken });
  assert.equal(patientWaitingForReceipt.payload.emergencies[0].status, 'arrived', 'patient portal sees the journey waiting for hospital receipt');
  assert.equal(patientWaitingForReceipt.payload.emergencies[0].handover.crewConfirmed, true, 'patient portal sees the crew-first acknowledgement');
  const crewWaitingForReceipt = await request('/api/snapshot', { token: nextCrewToken });
  assert.equal(crewWaitingForReceipt.payload.emergencies[0].handover.crewConfirmed, true, 'ambulance portal retains its pending crew confirmation');
  const hospitalSecondReceipt = await request(`/api/hospital/referrals/${nextReferralId}/receive`, { method: 'POST', token: hospitalToken, body: { bloodUsed: {} } });
  assert.equal(hospitalSecondReceipt.status, 200, 'hospital can confirm receipt after the crew has already confirmed handover');
  assert.equal(hospitalSecondReceipt.payload.completed, true, 'hospital receipt completes the second journey when the crew acknowledgement already exists');
  assert.equal(hospitalSecondReceipt.payload.emergency.status, 'completed', 'shared server completes the second journey in the reverse acknowledgement order');
  const patientSecondCompletion = await request('/api/snapshot', { token: nextPatientToken });
  assert.equal(patientSecondCompletion.payload.emergencies[0].status, 'completed', 'patient portal receives completion after the second acknowledgement');
  const crewSecondCompletion = await request('/api/snapshot', { token: nextCrewToken });
  assert.equal(crewSecondCompletion.payload.profile.status, 'available', 'ambulance crew returns to available after reverse-order handover');
  assert.equal(crewSecondCompletion.payload.profile.activeEmergencyId, null, 'ambulance active assignment is cleared after reverse-order handover');

  // Exercise partial-match referral delivery and multiple simultaneous
  // accepted ambulances at one hospital. The second hospital has two ICU beds
  // but reports none of the other requested capabilities.
  const multiPickup = { lat: 18.0195, lng: 79.5715 };
  const multiRequest1 = await createPatientEmergency(patient1Token, 'Multi-arrival patient one', multiPickup);
  const multiRequest2 = await createPatientEmergency(patient2Token, 'Multi-arrival patient two', { lat: 18.0198, lng: 79.5718 });
  assert.equal(multiRequest1.status, 201, 'first additional patient request is created');
  assert.equal(multiRequest2.status, 201, 'second additional patient request is created');
  const multiEmergency1 = multiRequest1.payload.emergency;
  const multiEmergency2 = multiRequest2.payload.emergency;
  const tokenForCrew = crewId => crewId === 'CREW-001' ? crew1Token : crewId === 'CREW-002' ? crew2Token : null;
  const multiCrew1Token = tokenForCrew(multiEmergency1.assignment?.crewId);
  const multiCrew2Token = tokenForCrew(multiEmergency2.assignment?.crewId);
  assert.ok(multiCrew1Token && multiCrew2Token && multiCrew1Token !== multiCrew2Token, 'two available crews receive the two new requests independently');
  await takeCrewToPickup(multiCrew1Token, multiEmergency1.id, multiEmergency1.pickupLocation.coords, { lat: partialHospitalProfile.lat, lng: partialHospitalProfile.lng });
  await takeCrewToPickup(multiCrew2Token, multiEmergency2.id, multiEmergency2.pickupLocation.coords, { lat: partialHospitalProfile.lat, lng: partialHospitalProfile.lng });
  assert.equal((await request('/api/hospital/status', { method: 'PATCH', token: partialHospitalToken, body: { status: 'limited' } })).status, 200, 'hospital can enable limited-capacity mode');
  const partialReferral1 = await sendReferral(multiCrew1Token, multiEmergency1.id, { id: partialHospitalProfile.id, lat: partialHospitalProfile.lat, lng: partialHospitalProfile.lng }, patientAssessment(), null);
  const limitedMatch = await request('/api/hospitals/match', { method: 'POST', token: multiCrew2Token, body: { patientAssessment: patientAssessment(), origin: multiEmergency2.pickupLocation.coords, emergencyId: multiEmergency2.id } });
  assert.equal(limitedMatch.payload.hospitals.find(h => h.id === partialHospitalProfile.id).canReceiveReferrals, false, 'limited-capacity hospital is not eligible while one incoming referral is active');
  const blockedLimitedReferral = await sendReferral(multiCrew2Token, multiEmergency2.id, { id: partialHospitalProfile.id, lat: partialHospitalProfile.lat, lng: partialHospitalProfile.lng }, patientAssessment(), null);
  assert.equal(blockedLimitedReferral.status, 400, 'limited-capacity hospital rejects a second concurrent incoming request');
  assert.equal((await request('/api/hospital/status', { method: 'PATCH', token: partialHospitalToken, body: { status: 'accepting' } })).status, 200, 'hospital can return to accepting multiple referrals');
  const partialReferral2 = await sendReferral(multiCrew2Token, multiEmergency2.id, { id: partialHospitalProfile.id, lat: partialHospitalProfile.lat, lng: partialHospitalProfile.lng }, patientAssessment(), null);
  assert.equal(partialReferral1.status, 201, `first partial-match referral is delivered: ${JSON.stringify(partialReferral1.payload)}`);
  assert.equal(partialReferral2.status, 201, `second partial-match referral is delivered to the same hospital: ${JSON.stringify(partialReferral2.payload)}`);
  assert.ok(partialReferral1.payload.referral.match.missing.length > 0, 'partial referral records resource gaps for hospital review');
  const partialHospitalSnapshot = await request('/api/snapshot', { token: partialHospitalToken });
  assert.equal(partialHospitalSnapshot.payload.referrals.filter(ref => ref.status === 'pending').length, 2, 'hospital dashboard receives multiple pending ambulance requests');
  const unacknowledgedPartialAccept = await request(`/api/hospital/referrals/${partialReferral1.payload.referral.id}/respond`, { method: 'POST', token: partialHospitalToken, body: { decision: 'accepted' } });
  assert.equal(unacknowledgedPartialAccept.status, 400, 'backend rejects partial-match acceptance until the hospital explicitly acknowledges gaps');
  const partialAccepts = await Promise.all([
    request(`/api/hospital/referrals/${partialReferral1.payload.referral.id}/respond`, { method: 'POST', token: partialHospitalToken, body: { decision: 'accepted', acknowledgeGaps: true } }),
    request(`/api/hospital/referrals/${partialReferral2.payload.referral.id}/respond`, { method: 'POST', token: partialHospitalToken, body: { decision: 'accepted', acknowledgeGaps: true } })
  ]);
  assert.ok(partialAccepts.every(result => result.status === 200), 'hospital can accept multiple simultaneous referrals when it has sufficient bed capacity');
  assert.ok(partialAccepts.every(result => result.payload.referral.resourceReservation.acceptedWithGaps === true && result.payload.referral.gapsAcknowledgedAt && result.payload.referral.gapsAcknowledgedBy === partialHospitalProfile.id), 'partial-match acceptance records the hospital gap acknowledgement');
  const multiAcceptedSnapshot = await request('/api/snapshot', { token: partialHospitalToken });
  const activeMultiReferrals = multiAcceptedSnapshot.payload.referrals.filter(ref => ['accepted', 'arrived'].includes(ref.status));
  assert.equal(activeMultiReferrals.length, 2, 'hospital snapshot retains two independent accepted incoming journeys');
  assert.equal(new Set(activeMultiReferrals.map(ref => ref.emergencyId)).size, 2, 'each accepted ambulance remains attached to its own emergency');
  assert.ok(activeMultiReferrals.every(ref => ref.emergency.status === 'enroute'), 'both accepted ambulance journeys independently enter the hospital leg');

  for (let i = 1; i <= 13; i++) {
    const extra = hospitalRegistrationBody();
    extra.hospitalName = `Field Test Hospital ${i}`;
    extra.email = `field-hospital-${i}@example.test`;
    extra.username = `field-hospital-${i}`;
    extra.address = `${i} Test Road, Warangal`;
    extra.phone = `+919000001${String(i).padStart(3, '0')}`;
    extra.directoryHospitalId = '';
    extra.latitude = 17.95 + (i * 0.001);
    extra.longitude = 79.55 + (i * 0.001);
    const created = await request('/api/auth/hospital/register', { method: 'POST', body: extra });
    assert.equal(created.status, 201, `successful hospital registration ${i + 1} remains available within the per-IP allowance`);
  }
  const overLimit = hospitalRegistrationBody();
  overLimit.hospitalName = 'Field Test Hospital Over Limit';
  overLimit.email = 'field-hospital-over-limit@example.test';
  overLimit.username = 'field-hospital-over-limit';
  overLimit.address = '99 Test Road, Warangal';
  overLimit.directoryHospitalId = '';
  const blockedAtLimit = await request('/api/auth/hospital/register', { method: 'POST', body: overLimit });
  assert.equal(blockedAtLimit.status, 429, 'successful-account registration limit still protects the endpoint after 15 creations');
  assert.ok(blockedAtLimit.payload.retryAfterSeconds > 0, 'rate limit response tells the user how long to wait');

  const stored = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.deepEqual([stored.patients.length, stored.patients.filter(p => p.guest).length], [3, 1], 'two patient accounts and one guest persist');
  assert.equal(stored.crews.length, 2, 'two crew accounts persist');
  assert.equal(stored.hospitals.filter(h => h.isClaimed).length, 15, 'all successful test hospital accounts persist');
  assert.equal(stored.hospitals.length, 15, 'only manually registered hospital accounts are retained');
  assert.equal(stored.hospitalReferrals.length, 5, 'declined, completed and concurrent partial-match referrals remain in history');
  assert.equal(stored.hospitalAdmissions.length, 1, 'direct walk-in admission and discharge are retained in the hospital ledger');
  assert.ok(stored.patients.every(p => p.guest || (p.passwordHash && p.passwordSalt)), 'patient passwords are hashed server-side');
  assert.ok(stored.crews.every(c => c.passwordHash && c.passwordSalt), 'crew passwords are hashed server-side');
  assert.ok(stored.hospitals.filter(h => h.isClaimed).every(h => h.passwordHash && h.passwordSalt), 'hospital passwords are hashed server-side');

  console.log('PASS: all four portal pages, hospital assets and shared APIs return HTTP 200');
  console.log('PASS: schema v4 starts with zero accounts, hospital locations, requests and admissions');
  console.log('PASS: clean-start directory contains no pre-created hospital records');
  console.log('PASS: hospital registration validates password, location and bed-capacity invariants; invalid and duplicate submissions do not consume the creation allowance');
  console.log('PASS: successful hospital account creation has a clear per-IP limit and Retry-After guidance');
  console.log('PASS: hospital account login, password hashing, duplicate prevention and private snapshot');
  console.log('PASS: hospital registration creates a fresh independent hospital account');
  console.log('PASS: patient and crew accounts register and authenticate');
  console.log('PASS: invalid/missing/stale/inaccurate GPS fixes are rejected');
  console.log('PASS: two queued patient requests are assigned to two available crews');
  console.log('PASS: assigned crew snapshots carry exact patient pickup address and coordinates');
  console.log('PASS: pickup and hospital arrival geofences enforce fresh accurate device GPS');
  console.log('PASS: server-side hospital matching ranks compatibility before proximity and permits eligible partial matches');
  console.log('PASS: limited mode keeps its one-referral cap while accepting mode supports concurrent partial-match referrals when capacity permits');
  console.log('PASS: hospital can pause referrals and resume acceptance');
  console.log('PASS: two pending referrals competing for the last ICU bed cannot both reserve it');
  console.log('PASS: hospital resource edits cannot erase server-managed occupied/reserved counts');
  console.log('PASS: declined referral is excluded from the same emergency shortlist and external map fallback remains available');
  console.log('PASS: already-signed-in hospital polling receives new ambulance referrals without a page reload');
  console.log('PASS: hospital referral delivery does not depend on road-routing availability and does not fabricate an ETA');
  console.log('PASS: patient, ambulance and hospital portals all receive the same referral, acceptance, live arrival and handover states');
  console.log('PASS: hospital dashboard receives arrival, ambulance position and route geometry');
  console.log('PASS: hospital receipt moves reserved bed/equipment to occupied/in-use and consumes recorded blood');
  console.log('PASS: patient journey completes only after both hospital and crew handover confirmations in either order');
  console.log('PASS: discharge releases bed/equipment but does not restore consumed blood units');
  console.log('PASS: direct walk-in admissions support multi-unit equipment and blood consumption; discharge releases reusable capacity');
  console.log('PASS: patient can request again and completed history remains');
  console.log('PASS: private data file is not served over HTTP');
  console.log('ALL THREE-PORTAL INTEGRATION TESTS PASSED');
}

run().catch(error => {
  console.error('INTEGRATION TEST FAILED:', error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(2000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

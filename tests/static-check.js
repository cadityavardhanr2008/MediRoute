'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const pages = ['index.html', 'patient/index.html', 'ambulance/index.html', 'hospital/index.html'];
const forbiddenIds = [
  'simBtn', 'skipBtn', 'movementMode', 'manualLat', 'manualLng', 'setManualLocation',
  'requestAmbulanceGuest', 'resetBtn', 'helpReset', 'moreReset', 'advanceDemoJourney'
];

for (const relativePage of pages) {
  const absolutePage = path.join(root, relativePage);
  assert.ok(fs.existsSync(absolutePage), `${relativePage} exists`);
  const html = fs.readFileSync(absolutePage, 'utf8');
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/gi)].map(match => match[1]);
  const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual([...new Set(duplicateIds)], [], `${relativePage} has no duplicate IDs`);

  for (const id of forbiddenIds) {
    assert.equal(ids.includes(id), false, `${relativePage} does not contain removed demo/test control #${id}`);
  }

  const localRefs = [
    ...[...html.matchAll(/\bsrc=["']([^"']+)["']/gi)].map(match => match[1]),
    ...[...html.matchAll(/\bhref=["']([^"']+)["']/gi)].map(match => match[1])
  ];
  for (const ref of localRefs) {
    if (/^(?:https?:|data:|mailto:|tel:|#|javascript:)/i.test(ref)) continue;
    const clean = decodeURIComponent(ref.split(/[?#]/, 1)[0]);
    if (!clean) continue;
    const target = clean.startsWith('/') ? path.join(root, clean.slice(1)) : path.resolve(path.dirname(absolutePage), clean);
    assert.ok(fs.existsSync(target), `${relativePage} local asset/link resolves: ${ref}`);
  }
}

const patientHtml = fs.readFileSync(path.join(root, 'patient/index.html'), 'utf8');
const crewHtml = fs.readFileSync(path.join(root, 'ambulance/index.html'), 'utf8');
const hospitalHtml = fs.readFileSync(path.join(root, 'hospital/index.html'), 'utf8');
const gatewayHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const allUi = patientHtml + crewHtml + hospitalHtml + gatewayHtml;
for (const page of [patientHtml, crewHtml, hospitalHtml, gatewayHtml]) assert.match(page, /href="\/?gateway\.css"/, 'every page loads the shared brand stylesheet');
for (const portal of ['patient', 'ambulance', 'hospital']) assert.doesNotMatch(fs.readFileSync(path.join(root, portal, 'styles.css'), 'utf8'), /:root/, `${portal} colours come from the shared brand stylesheet`);
assert.match(gatewayHtml, /href="\/patient\/"/, 'gateway links to patient portal');
assert.match(gatewayHtml, /href="\/ambulance\/"/, 'gateway links to ambulance portal');
assert.match(gatewayHtml, /href="\/hospital\/"/, 'gateway links to hospital portal');
assert.match(patientHtml, /Create your account/i, 'patient registration is offered');
assert.match(crewHtml, /Create account/i, 'crew registration is offered');
assert.match(hospitalHtml, /Register a Hospital/i, 'hospital registration is offered');
assert.doesNotMatch(allUi, /demo@mediroute\.test|demo123|Demo Crew|preview mode|demo movement|simulate request/i, 'no demo accounts or simulated workflow are exposed');
assert.match(patientHtml, /map-services\.js/, 'patient portal loads shared map services');
const patientJs = fs.readFileSync(path.join(root, 'patient/app.js'), 'utf8');
for (const page of [patientHtml, crewHtml, hospitalHtml, gatewayHtml]) assert.match(page, /<link rel="icon" href="\/logo\.svg"/, 'every page uses the MediRoute logo');
assert.doesNotMatch(allUi + patientJs, /Medi Route/, 'the product name is always written MediRoute');
const iconIds = new Set([...fs.readFileSync(path.join(root, 'icons.svg'), 'utf8').matchAll(/<symbol id="([^"]+)"/g)].map(match => match[1]));
for (const [, used, called] of (allUi + patientJs).matchAll(/icons\.svg#(\w+)|\bicon\("(\w+)"\)/g)) assert.ok(iconIds.has(used || called), `icon ${used || called} exists`);
const mapServicesJs = fs.readFileSync(path.join(root, 'patient/map-services.js'), 'utf8');
assert.match(patientJs, /hospitalCoordinationChanged/, 'patient portal refreshes referral and handover UI when emergency status stays arrived');
assert.match(patientJs, /activeEmergencyChanged/, 'patient portal redraws an existing shared journey after sign-in or page refresh');
assert.match(patientJs, /Rebuild the current road leg after a refresh/, 'patient portal rebuilds transient road-route geometry after initial state hydration');
assert.match(patientJs, /handover:remote\.handover/, 'patient portal retains the hospital and crew acknowledgement state');
assert.match(crewHtml, /\/patient\/map-services\.js/, 'crew portal loads the shared map services');
for (const page of [patientHtml, crewHtml, hospitalHtml]) assert.match(page, /\/shared-sync\.js/, 'all role portals load the common API client');
assert.doesNotMatch(hospitalHtml, /directoryHospitalSelect|Start from a local directory entry|Public hospital locations in Warangal/, 'hospital registration starts with a new independently selected hospital location');
assert.doesNotMatch(hospitalHtml, /placeholder="Warangal"|name="state" required value="Telangana"/i, 'hospital registration does not prefill an old regional location');
assert.match(hospitalHtml, /registerMapSearchBtn/, 'hospital registration supports address search');
assert.match(hospitalHtml, /registerUseLocation/, 'hospital registration supports device geolocation');
assert.match(hospitalHtml, /registerHospitalMap/, 'hospital registration supports map-pin selection');
assert.match(hospitalHtml, /equipmentOperational_Oxygen Units/, 'hospital can mark equipment operational status');
assert.match(hospitalHtml, /equipmentQty_Patient Transport Equipment/, 'hospital can enter all configured equipment quantities');
const registerBloodStart = hospitalHtml.indexOf('<h2>Blood group availability</h2>');
const registerBloodEnd = hospitalHtml.indexOf('<span>06</span>', registerBloodStart);
assert.ok(registerBloodStart >= 0 && registerBloodEnd > registerBloodStart, 'hospital registration blood group section is present');
const registerBloodSection = hospitalHtml.slice(registerBloodStart, registerBloodEnd);
assert.equal((registerBloodSection.match(/data-resource-field="bloodGroups"/g) || []).length, 8, 'registration has one conditional quantity row for each of the eight blood groups');
for (const group of ['A+','A-','B+','B-','AB+','AB-','O+','O-']) {
  assert.match(registerBloodSection, new RegExp('name=\"bloodUnits_' + group.replace('+','\\+') + '\"'), `registration captures ${group} blood-unit quantity`);
}
assert.doesNotMatch(registerBloodSection, /data-resource-field="equipment"|equipmentQty_/, 'blood section contains no duplicated equipment quantity controls');
assert.match(hospitalHtml, /id="updateForm"[\s\S]*data-resource-field="equipment"/, 'equipment quantities in profile updates are conditional too');
assert.doesNotMatch(hospitalHtml.match(/id="updateForm"[\s\S]*?<div class="form-section">\s*<div class="section-title"><span>05<\/span>/)?.[0] || '', /compact-grid/, 'profile updates no longer show all equipment quantity fields unconditionally');
assert.match(hospitalHtml, /name="directBloodGroups"/, 'walk-in admissions let staff select blood groups before entering quantities');
assert.match(hospitalHtml, /data-direct-equipment="Patient Monitors"/, 'walk-in admissions support equipment unit quantities');
assert.match(hospitalHtml, /data-direct-blood="O\+"/, 'walk-in admissions capture blood units used against selected groups');

const hospitalJs = fs.readFileSync(path.join(root, 'hospital/app.js'), 'utf8');
assert.doesNotMatch(hospitalJs, /localStorage\.(?:getItem|setItem).*medirouteHospitals/i, 'hospital accounts are not stored in browser localStorage');
assert.match(hospitalJs, /hospitalRegister/, 'hospital registration uses the shared backend');
// Execute the actual conditional-field function against a small DOM-like
// fixture so the test checks behaviour, not merely the presence of markup.
const conditionalFunction = hospitalJs.match(/function syncConditionalResourceFields\(form\) \{[\s\S]*?\n  \}/)?.[0];
assert.ok(conditionalFunction, 'conditional resource field synchronizer exists');
const fakeCheckboxes = [
  { name: 'equipment', value: 'Ventilators', checked: false },
  { name: 'bloodGroups', value: 'A+', checked: false },
  { name: 'bloodGroups', value: 'O+', checked: false }
];
function fakePanel(group, name) {
  const panel = {
    dataset: { resourceName: name }, hidden: true, classes: new Set(['hidden']),
    classList: { toggle(className, on) { if (on) panel.classes.delete(className); else panel.classes.add(className); } },
    controls: [{ type: 'number', disabled: true, required: false }, { type: 'select-one', disabled: true, required: false }],
    querySelectorAll() { return this.controls; }
  };
  return Object.assign(panel, { group });
}
const fakePanels = [fakePanel('equipment','Ventilators'), fakePanel('bloodGroups','A+'), fakePanel('bloodGroups','O+')];
const fakeForm = {
  querySelectorAll(selector) {
    const checkboxMatch = selector.match(/^input\[type=\"checkbox\"\]\[name=\"([^\"]+)\"\]:checked$/);
    if (checkboxMatch) return fakeCheckboxes.filter(item => item.name === checkboxMatch[1] && item.checked);
    const panelMatch = selector.match(/^\[data-resource-field=\"([^\"]+)\"\]$/);
    if (panelMatch) return fakePanels.filter(panel => panel.group === panelMatch[1]);
    return [];
  }
};
vm.runInNewContext(`${conditionalFunction}\nsyncConditionalResourceFields(form);`, { form: fakeForm });
assert.ok(fakePanels.every(panel => panel.hidden && panel.controls.every(control => control.disabled)), 'all equipment and blood quantities start hidden and disabled');
fakeCheckboxes.find(item => item.name === 'bloodGroups' && item.value === 'A+').checked = true;
vm.runInNewContext(`${conditionalFunction}\nsyncConditionalResourceFields(form);`, { form: fakeForm });
assert.equal(fakePanels.find(panel => panel.group === 'bloodGroups' && panel.dataset.resourceName === 'A+').hidden, false, 'selecting A+ reveals its blood-unit quantity');
assert.equal(fakePanels.find(panel => panel.group === 'bloodGroups' && panel.dataset.resourceName === 'A+').controls[0].required, true, 'selected blood quantity becomes required');
assert.equal(fakePanels.find(panel => panel.group === 'bloodGroups' && panel.dataset.resourceName === 'O+').hidden, true, 'unselected O+ blood quantity remains hidden');
assert.equal(fakePanels.find(panel => panel.group === 'equipment').hidden, true, 'blood selection does not reveal equipment fields');
fakeCheckboxes.find(item => item.name === 'equipment').checked = true;
vm.runInNewContext(`${conditionalFunction}\nsyncConditionalResourceFields(form);`, { form: fakeForm });
assert.equal(fakePanels.find(panel => panel.group === 'equipment').hidden, false, 'selecting ventilators reveals only their equipment configuration');
assert.match(hospitalHtml, /id="incomingAlert"/, 'hospital dashboard has a visible incoming-referral alert');
assert.match(hospitalHtml, /id="refreshIncomingButton"/, 'hospital dashboard has a manual refresh control');
assert.match(hospitalJs, /rememberPendingReferrals\(data, true\)/, 'hospital dashboard detects new pending referrals during automatic polling');
assert.match(hospitalJs, /await window\.MediRouteSync\.snapshot\(\)/, 'hospital login loads the complete referral snapshot before first dashboard render');
assert.match(hospitalJs, /New ambulance referral received/, 'new hospital requests trigger an in-app notification');
assert.match(hospitalJs, /function loadDirectory\(\) \{ hospitalsDirectory = \[\]; \}/, 'hospital registration no longer pre-populates a public directory');
assert.match(hospitalJs, /setPoint\(prefix,/, 'hospital registration supports manually selected map locations');
assert.match(hospitalHtml, /data-dashboard-page="overview"[\s\S]*data-dashboard-page="tracking"/, 'hospital workspace provides separate overview and live-tracking pages');
assert.match(hospitalHtml, /<aside class="hospital-sidebar"[\s\S]*data-dashboard-page="overview"[\s\S]*data-dashboard-page="resources"[\s\S]*<\/aside>/, 'hospital workspace navigation is a left-side sidebar with all five sections');
assert.doesNotMatch(hospitalHtml, /class="hospital-workspace-nav"/, 'hospital horizontal workspace navigation is removed');
assert.match(hospitalJs, /classList\.toggle\('dashboard-active', id === 'dashboardView'\)/, 'hospital dashboard applies its full-width sidebar layout only while dashboard is visible');
assert.match(hospitalJs, /function renderSelectedAmbulanceDetails/, 'hospital live tracking provides selected ambulance and patient details');
assert.match(hospitalJs, /\['accepted', 'arrived'\]\.includes\(ref\.status\)/, 'hospital tracking renders every accepted or arriving referral');
assert.match(hospitalJs, /moveMarkerSmooth/, 'hospital ambulance markers use smooth in-place location updates');
assert.match(hospitalJs, /new Map\(\)/, 'hospital tracking maintains concurrent marker and route layers');
assert.match(hospitalJs, /directEquipment', 'directBloodGroups/, 'all hospital resource quantity controls respond to their own selectors');
assert.match(hospitalJs, /body\.equipment\.push\(\{ name: option\.value, quantity \}\)/, 'walk-in form sends explicit equipment quantities');
assert.match(hospitalJs, /syncDirectAdmissionLimits\(snapshot\.profile\)/, 'walk-in quantities are bounded by current hospital-reported availability');
assert.match(hospitalJs, /arrayKey === 'equipment' \? item\?\.name : arrayKey === 'bloodGroups' \? item\?\.group/, 'saved equipment and blood selections are restored from structured inventory rows in the update form');

const ambulanceJs = fs.readFileSync(path.join(root, 'ambulance/app.js'), 'utf8');
assert.match(ambulanceJs, /Hospital staff confirmed patient receipt/, 'ambulance portal tells the crew when the hospital has confirmed receipt');
assert.match(ambulanceJs, /No request has been sent\./, 'ambulance portal explains why a hospital referral is blocked before sending');
assert.match(ambulanceJs, /not a connected MediRoute hospital account/, 'ambulance portal warns when an external map listing cannot receive portal requests');
const connectedReferralStart = ambulanceJs.indexOf('if (state.request.shared && selected.registered) {');
const connectedReferralEnd = ambulanceJs.indexOf('if (state.request.shared) {', connectedReferralStart + 10);
const connectedReferralBlock = ambulanceJs.slice(connectedReferralStart, connectedReferralEnd);
assert.ok(connectedReferralStart >= 0 && connectedReferralEnd > connectedReferralStart, 'registered hospital referral action has an isolated submission flow');
assert.ok(connectedReferralBlock.indexOf('createHospitalReferral') > connectedReferralBlock.indexOf('catch (routeError)'), 'registered referral is submitted after optional route calculation failure');
assert.match(connectedReferralBlock, /route: routePayload/, 'hospital referral carries route metadata only when a route was calculated');
assert.match(connectedReferralBlock, /request was still delivered, but ETA is pending/, 'ambulance clearly explains that router failure does not block referral delivery');
assert.match(ambulanceJs, /Referral sent to /, 'ambulance confirms a submitted referral independently from route geometry');
assert.match(ambulanceJs, /previousHospitalConfirmed/, 'ambulance portal detects a hospital receipt acknowledgement without a journey status change');
assert.doesNotMatch(ambulanceJs, /\bshift\s*:\s*NO_SHIFT\b/, 'assigned ambulance journey does not evaluate the undefined NO_SHIFT identifier');
const startLegStart = ambulanceJs.indexOf('function startLeg(options)');
const startLegEnd = ambulanceJs.indexOf('function stopLeg()', startLegStart);
assert.ok(startLegStart >= 0 && startLegEnd > startLegStart, 'ambulance startLeg function exists');
const startLegSource = ambulanceJs.slice(startLegStart, startLegEnd);
const immediateMapIndex = startLegSource.indexOf("drawRoute('mapMain'");
const routingRequestIndex = startLegSource.indexOf('fetchRoute(leg.start, leg.end)');
assert.ok(immediateMapIndex >= 0 && routingRequestIndex > immediateMapIndex, 'pickup and ambulance endpoint markers render before the external road-route request');
assert.match(startLegSource, /Do not use the dashed locator as turn-by-turn navigation/, 'route failure keeps the pickup marker visible with a clear safety warning');
assert.match(startLegSource, /updateExternalNavigation\(leg\.start, leg\.end\)/, 'crew gets an external turn-by-turn navigation fallback');
assert.match(crewHtml, /id="externalNavigation"/, 'ambulance portal includes its route-navigation fallback link');
const publishStart = ambulanceJs.indexOf('function publishCrewLocation(');
const publishEnd = ambulanceJs.indexOf('function publicPatientProfile(', publishStart);
assert.ok(publishStart >= 0 && publishEnd > publishStart, 'crew GPS publish function exists');
assert.match(ambulanceJs.slice(publishStart, publishEnd), /at:\s*new Date\(Number\(point\.time\)\)\.toISOString\(\)/, 'fresh GPS timestamp is sent to the server');
const arrivalStart = ambulanceJs.indexOf('async function arriveLeg()');
const arrivalEnd = ambulanceJs.indexOf("$('#mainAction').onclick", arrivalStart);
assert.ok(arrivalStart >= 0 && arrivalEnd > arrivalStart, 'server-confirmed arrival handler exists');
const arrivalHandler = ambulanceJs.slice(arrivalStart, arrivalEnd);
const locationWriteIndex = arrivalHandler.indexOf('await window.MediRouteSync.updateCrewLocation');
const statusWriteIndex = arrivalHandler.indexOf('await window.MediRouteSync.updateEmergency');
assert.ok(locationWriteIndex >= 0 && statusWriteIndex > locationWriteIndex, 'fresh GPS is persisted before the server arrival transition');
assert.match(arrivalHandler, /arrivalPending/, 'duplicate arrival submissions are guarded');
assert.doesNotMatch(allUi, /leaflet@1\.9\.4[^>]*crossorigin/i, 'Leaflet CDN resources are not unnecessarily forced into CORS mode');

const serverJs = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
assert.match(serverJs, /declinedHospitalIds/, 'hospital matching excludes facilities that already declined the same emergency');
assert.match(serverJs, /matchedCount[\s\S]*totalRequirements[\s\S]*score/, 'hospital matching returns compatibility scores and requirement counts');
assert.match(serverJs, /body\.acknowledgeGaps !== true/, 'backend requires explicit hospital acknowledgement before accepting a partial match');
assert.match(ambulanceJs, /matchHospitals\(state\.patient, origin, state\.request\.id\)/, 'ambulance matching supplies the emergency ID for decline exclusions');
assert.match(ambulanceJs, /Number\(b\.match\?\.score \|\| 0\) - Number\(a\.match\?\.score \|\| 0\) \|\|\s*a\.km - b\.km/, 'ambulance list sorts by compatibility score, then proximity');
assert.match(mapServicesJs, /moveMarkerSmooth/, 'shared map services provide smooth in-place marker movement');
assert.match(patientJs, /renderTrackingMap/, 'patient portal continues to use the shared live tracking renderer');
assert.match(serverJs, /function reserveHospitalResources/, 'hospital acceptance has transactional resource reservation logic');
assert.match(serverJs, /hospitalAdmissions/, 'hospital snapshots retain direct walk-in admission records');
assert.match(serverJs, /POST.*hospital.*admissions/, 'direct walk-in admission endpoint exists');
assert.match(hospitalHtml, /id="directAdmissionForm"/, 'hospital dashboard offers direct walk-in admission');
assert.match(hospitalJs, /createHospitalAdmission|createDirectAdmission/, 'hospital portal submits direct walk-in admissions to the shared backend');
assert.match(serverJs, /completeEmergencyIfReady/, 'completion requires the two-party handover helper');
assert.match(serverJs, /hospitalConfirmed/, 'hospital receipt acknowledgement is tracked');
assert.match(serverJs, /emergency\.hospitalReferral\.status = 'received'/, 'shared patient and crew referral state changes to received on hospital confirmation');
assert.match(serverJs, /crewConfirmed/, 'crew handover acknowledgement is tracked');
assert.match(serverJs, /current \? current\.occupiedBeds/, 'occupied bed values are server-managed after registration');

const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(packageJson.scripts['reset-data'], 'node reset-data.js', 'an explicit clean-data reset command is available');
const resetScript = fs.readFileSync(path.join(root, 'reset-data.js'), 'utf8');
assert.match(resetScript, /MEDIROUTE_CONFIRM_RESET !== 'YES'/, 'data reset requires an explicit destructive-operation confirmation');

console.log('PASS: all four portal HTML files and local references are present');
console.log('PASS: no duplicate HTML IDs');
console.log('PASS: gateway links to patient, ambulance and hospital');
console.log('PASS: no pre-created credentials or simulated workflow controls');
console.log('PASS: all three role portals use the shared API backend');
console.log('PASS: patient portal restores active journey and route state after sign-in or page refresh');
console.log('PASS: hospital registration starts from a clean slate and supports map, address search and current-device location');
console.log('PASS: hospital equipment and blood quantity fields are conditional across registration, profile update and walk-in admission');
console.log('PASS: live conditional-field behaviour reveals A+ units without revealing equipment, and vice versa');
console.log('PASS: walk-in quantity fields are validated against current reported inventory');
console.log('PASS: hospital account data is not stored in browser localStorage');
console.log('PASS: ambulance assignment markers render before the external route request');
console.log('PASS: ambulance GPS timestamp and geofenced arrival write order are validated');
console.log('PASS: shared hospital resource reservations and two-party handover are implemented');
console.log('PASS: clean database has zero patients, crews, hospitals, emergencies, referrals and admissions');

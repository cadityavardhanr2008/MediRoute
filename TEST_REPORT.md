# MediRoute v1.3.1 Test Report

## Scope of this release

This release corrects the hospital workspace navigation to use a patient-portal-style left sidebar on desktop and a compact scrollable navigation strip on smaller screens. It retains the five existing hospital workspace views and their `data-dashboard-page` / `data-dashboard-page-panel` hooks. The hospital name is reflected in the sidebar footer.

This is a presentation/layout correction. It does not modify GPS acquisition, GPS publishing, crew heartbeat, geolocation validation, route calculation, dispatch, geofencing, hospital referral rules, or resource reservation logic.

## Validation

- `npm test`: **passed** (43 PASS checks).
- JavaScript syntax: **passed** for all 10 project JavaScript files using `node --check`.
- HTML IDs and local asset references: **passed** through the project static-check suite; all four HTML pages have no duplicate IDs.
- CSS parsing: **passed** for all four stylesheets (zero parser errors).
- Release ZIP integrity: checked after packaging.

## Manual verification still required

Physical browser/device testing is still required for responsive layout appearance, Leaflet rendering after switching dashboard pages, and real-device GPS/map updates. Automated source and integration tests do not prove that external map providers or device geolocation work in every environment.

# MediRoute 1.3.1 — Verification report

**Date:** 4 November 2026  
**Build:** 1.3.1 — integrated patient, ambulance and hospital portals  
**Runtime used:** Node.js v22.16.0

## Automated verification — passed

`npm test` completed successfully with **43 PASS checks** across static/source validation and isolated three-portal backend integration tests.

All **10 JavaScript files** passed `node --check`:

- `server.js`
- `shared-sync.js`
- `seed-hospitals.js`
- `reset-data.js`
- `patient/app.js`
- `patient/map-services.js`
- `ambulance/app.js`
- `hospital/app.js`
- `tests/static-check.js`
- `tests/integration.js`

The integration suite runs against a temporary data directory; it does not populate the shipped release database.

## Existing 1.3.0 behaviour retained and verified

### Compatibility-first hospital referrals

- Backend hospital matching calculates a requirement score and returns matched/total requirement counts and explicit missing items.
- Matching results sort eligible connected hospitals by compatibility score, then by distance and name. This makes proximity the tie-breaker when hospitals have equal compatibility.
- Connected hospitals with partial non-bed matches remain selectable for an ambulance referral when the account is operational, the saved location is valid and resource information is fresh.
- A referral cannot be submitted to a directory-only or unregistered hospital as a connected referral.
- The receiving hospital cannot accept a referral if the currently requested bed category lacks sufficient capacity.
- Acceptance with missing non-bed requirements is blocked unless hospital staff explicitly acknowledges the gaps. The acknowledgement is recorded against the referral.
- Pending hospital referral snapshots recalculate match and bed availability against the latest inventory, rather than showing only the values from when the crew created the referral.
- Only resources actually available are reserved; the hospital snapshot and referral record retain the acknowledged gaps.
- A declined hospital is recorded against that emergency and excluded from the same emergency's subsequent match results. Another partially compatible hospital remains selectable. A later, separate emergency can match the previously declined hospital again.

### Multiple concurrent referrals

- Multiple patient/crew journeys can send referrals to the same registered hospital in Accepting mode. Limited capacity mode retains its original one-active-referral restriction, and Not accepting blocks new requests.
- The integration suite first verifies Limited capacity mode blocks a second active request, then switches to Accepting mode and submits/accepts two partial-match referrals concurrently at a hospital with enough ICU bed capacity. It also verifies that a still-pending request reflects the current bed availability after another request reserves the final bed.
- Both referrals retain separate IDs and independent emergency state.
- The hospital snapshot returns both accepted incoming journeys, demonstrating multi-referral backend support.
- The existing last-bed reservation race check remains in the suite: two referrals competing for the final ICU bed cannot both reserve it.

### Hospital workspace and map source checks

- Hospital HTML includes separate Overview, Referrals, Live Tracking, Patients & Admissions, and Hospital & Resources workspaces.
- Overview and full tracking map containers are present.
- Full tracking contains a selected-ambulance details region below the map.
- Hospital tracking maintains separate marker and route layers for multiple referrals and updates markers using the shared smooth movement helper.
- Accepted and arrived referrals are considered for incoming tracking; pending referrals are not misrepresented as accepted journeys.
- Existing hospital resource, referral, admission, receipt and discharge endpoints remain covered by the integration suite.

### Clean-start data and reset protection

The shipped `data/mediroute-data.json` contains exactly these empty arrays:

- `patients`: 0
- `crews`: 0
- `hospitals`: 0
- `emergencies`: 0
- `hospitalReferrals`: 0
- `hospitalAdmissions`: 0

There are no seeded hospital locations, sample accounts, demo credentials or pre-filled journeys. `seed-hospitals.js` exports an empty list. The server does not repopulate a hospital directory at startup.

The integration suite also checks that `reset-data.js` refuses to run without `MEDIROUTE_CONFIRM_RESET=YES`, preserves an existing data file on the refused invocation, and clears all six record arrays when the explicit confirmation is supplied.

### 1.3.1 hospital navigation correction

- Replaced the horizontal hospital workspace tabs with a left-side navigation sidebar modelled on the patient portal's signed-in layout.
- Preserved all five existing workspace page panels and their `data-dashboard-page` navigation hooks.
- Preserved the pending-referral count, overview and tracking map containers, map render functions, operational-status controls, update-details action, and logout action.
- Added responsive compact navigation for tablet and mobile layouts.
- The only JavaScript changes in this correction are dashboard-layout class handling, populating the sidebar hospital name, and the sidebar brand's Overview navigation click handler. No GPS acquisition, coordinate publishing, crew heartbeat, routing, dispatch, geofence, referral, or resource-accounting code was changed in this correction.

## Existing workflow regression coverage

The automated suite continues to cover:

- Patient, ambulance crew and hospital registration/authentication.
- Password hashing and protection of private account fields.
- Invalid, missing, stale and inaccurate GPS rejection.
- Assignment of two patient requests to two eligible crews.
- Pickup and hospital-arrival geofences.
- Patient pickup/intake and shared emergency status.
- Hospital resource validation and server-side reservations.
- Hospital pause/resume referral status.
- Hospital polling receiving referrals without a page reload.
- Referral delivery without fabricated route/ETA data when external routing is unavailable.
- Patient, ambulance and hospital snapshots sharing referral, arrival and handover state.
- Both possible two-party handover confirmation orders.
- Bed/equipment occupation, blood consumption and discharge release behaviour.
- Direct walk-in admissions and discharge.
- Repeat patient emergency requests and completed history.
- Private database file not served over HTTP.
- HTTP availability of portal pages and referenced local assets.

## Checks not completed in this environment

- A headless Chromium launch was attempted against the local server, but the browser process did not complete page navigation/rendering in this container. No browser visual pass is claimed.
- Leaflet tile loading, map-picker interaction, marker animation smoothness, map sizing, device GPS permissions, road-route provider behaviour and two-/three-physical-device synchronization still require manual verification in Chrome/Safari over HTTPS.
- Public Nominatim, OSRM and tile-provider services were not stress-tested and may be rate-limited or unavailable.
- No Render or other production deployment was performed.

## Important persistence note for an existing deployment

The included release JSON is completely empty. An existing Render persistent disk or reused `DATA_DIR` is separate from this shipped file and is intentionally **not erased on application startup**. To intentionally clear an existing data directory, stop the server, back up anything needed, then run:

```bash
MEDIROUTE_CONFIRM_RESET=YES npm run reset-data
```

For Render, set `DATA_DIR=/var/data` in the reset command's environment. The reset utility is destructive and requires this explicit confirmation variable.

## Result and release boundary

**43 automated checks passed; all 10 JavaScript files passed syntax checks; release data arrays are empty.** This verifies the tested source and API workflows, not physical device GPS, visual browser rendering, map-provider uptime or production resilience.

MediRoute remains an academic integrated field-test application, not a certified emergency dispatch, clinical decision-support or hospital information system. Do not use it to dispatch real emergency vehicles or make clinical decisions.

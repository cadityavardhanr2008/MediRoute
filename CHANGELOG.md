# Changelog

## 1.3.7 — request without an account

- Patient: "Request ambulance now" on the opening page needs only a mobile number. A guest can follow and cancel the trip until they close the page or sign out.
- Hospital: the logo on the opening page goes to the home page, like the other two portals.
- Restart the server after this update.

## 1.3.6 — live trip line

- Trip line: the patient, ambulance and hospital portals show the P / A / H route line from the home page, lit as far as the trip has got.
- Pop-ups: accept, decline, blood used, discharge and cancel questions use MediRoute's own pop-up instead of the browser's.
- One set of sizes for small text, cards, messages and tags in every portal.
- Patient: side menu and footer match the hospital portal. Hospital: the footer no longer runs under the side menu, and the "Pending" tag has its colour back.

## 1.3.5 — one look

- Brand: `gateway.css` now holds the colours, buttons, fields, cards, titles, labels and menus for every page. Change a colour there and it changes everywhere.
- Sign-in: the three portals share one layout, with the route line from the home page showing which stop you are at.
- Hospital: full-height side menu like the patient portal, without the second logo bar.
- Fields: darker borders, and 16px text so iPhones do not zoom in when you tap one.
- Fixes: a stray backslash in the hospital map hint, and the wrong line under "Create your account".

## 1.3.4 — links, phones and messages

- Navigation: a phone menu in the patient and hospital portals replaces the "More" page and the sideways-scrolling tabs. Every logo is a link, every portal has footer links, and page titles follow the open page.
- Links: `/patient`, `/ambulance` and `/hospital` work without the last slash. Unknown addresses show a MediRoute 404 page. A portal no longer opens with another role's session.
- Contacts: phone numbers and email addresses can be tapped.
- Messages: a notice appears when the connection is lost. Crew actions confirm success, and errors are no longer hidden behind an open sheet or dialog.
- Accessibility: darker status colours, keyboard focus stays inside open sheets, Escape closes them, and form errors are announced.
- Layout: the top bar, page and footer share the same left and right edges. No page scrolls sideways from 320px up; journey steps stack on phones and tablets.
- Wording: plainer text and error messages in all portals. Location help no longer assumes Chrome on a Mac.
- Tests: `npm test` works with saved accounts present. The empty-database check now uses a new temporary database.
- Search and sharing: descriptions for each page, a home-screen icon, and a copyright year that updates itself.

### Security

- Names shown on map labels are escaped. Before, a patient or hospital name could run code in another user's browser.
- A content security policy stops injected scripts and allows only this one map library version.
- Sign-in limits can no longer be avoided by sending a made-up address header. Set `TRUST_PROXY=1` behind a hosting proxy.
- An account locks for up to 10 minutes after 20 wrong passwords, wherever the guesses come from.
- Crew updates keep only known, checked fields. The destination can change only when the hospital journey starts, and a closed journey cannot be edited or counted twice.
- Phone numbers and email addresses are checked on the server for patients and their emergency contacts.

## 1.3.3 — speed and design polish

- Server: the data file is parsed once and reused until it changes, instead of on every request. Every lookup used by polling, sign-in and hospital matching goes through an index; no scan per referral, hospital or waiting request.
- Files: pages, scripts, styles and icons are kept by the browser and re-sent only after they are edited.
- Maps: tiles load only when a map is on, or nearly on, the screen.
- Instant updates with rollback: crew status, hospital emergency status, patient profile and discharges. Emergency requests, cancellations, referral decisions and handovers still wait for the server.
- Design: one spacing, type and corner scale on all pages, no gradients or glows, sentence-case labels, plainer wording, and the ambulance route line on the home page.
- Ambulance: the trip map no longer overflows its card on phones.

## 1.3.2 — security, journey and brand fixes

- Security: only the portal files, logo and icons are served over HTTP. `/Data/...` and encoded paths could previously download the patient database, and a malformed URL could stop the server.
- Dispatch: a crew more than 100 km (straight line) from the pickup is no longer assigned; the request stays in the queue.
- Matching: every need on the crew form is now counted, and an ICU need is matched against ICU beds. Hospitals can list Maternity and Burns care.
- Patient: a new request no longer reuses the previous pickup point, and signing out clears the previous patient's journey.
- Ambulance: a declined referral can be re-sent to another hospital, Break/Off duty survive a page refresh, a second trip draws its own map, and location can be re-enabled during a trip.
- Hospital: cancelling the decline prompt no longer declines the referral, and the logo stays inside the dashboard.
- Brand: one logo, icon set, font pair, colour palette, name and descriptor across all four pages.

## 1.3.1 — Hospital sidebar layout correction

- Replaced hospital horizontal tabs with a patient-style left sidebar and responsive compact mobile navigation.
- Preserved existing hospital workspaces and their data attributes/handlers.
- No location, GPS, routing, dispatch, referral or resource business logic changed in this correction.

# MediRoute changelog

## 1.3.0 — compatibility-first referrals, clean start and hospital workspace

- Changed hospital matching from an all-requirements gate to compatibility scoring. Connected hospitals are ranked by reported requirement match first, then straight-line proximity; the result includes matched/total counts, score and explicit gaps.
- Ambulance crews can send a referral to any operational, connected hospital with a fresh resource profile, including a partial match. A hospital must still have the requested bed capacity to accept; any other reported gaps require explicit acknowledgement by hospital staff, and only actually available resources are reserved.
- Hospital rejection records that hospital against the current emergency. Subsequent match requests omit it, and the ambulance portal automatically refreshes the remaining shortlist. The hospital is not permanently excluded from future emergencies.
- Removed all seeded hospital locations. A fresh release database contains no patient, crew or hospital accounts, no location-only hospitals, and no emergency, referral or admission records.
- Added an explicit, confirmation-guarded `npm run reset-data` command for users who need to clear an existing persistent data directory. The server never wipes a database automatically at startup.
- Redesigned the hospital portal into five focused workspaces: Overview, Referrals, Live Tracking, Patients & Admissions, and Hospital & Resources. Existing resource, referral, receipt, admission and discharge workflows remain connected to the same backend APIs.
- Pending hospital referral cards recalculate their match against current inventory, so newly reserved or newly replenished bed capacity is reflected when staff refreshes the dashboard.
- Added concurrent incoming-ambulance tracking to the hospital overview and full Live Tracking workspace. Each accepted/arriving referral has independent ambulance and pickup markers, route geometry, selection and patient/crew details beneath the full map.
- Added shared P/A/H letter marker styling and persistent map layers. GPS updates move existing markers; route geometry updates in place; automatic camera fitting occurs only on initial map setup, with a manual Fit all control for hospital tracking.
- Extended static and integration tests for clean data, reset protection, compatibility ordering, partial-match referrals, decline exclusion, explicit gap acknowledgement, concurrent hospital acceptance and multi-ambulance snapshots.

## 1.2.2 — hospital blood inventory and live incoming-referral fix

- Corrected the hospital registration Blood Group section: a duplicated block of equipment controls had been placed beneath the blood checkboxes. Registration now has dedicated A+, A−, B+, B−, AB+, AB−, O+ and O− unit inputs. Only the selected blood group's quantity field is displayed/enabled.
- Kept the existing equipment controls in the Medical Equipment section and preserved the already-correct blood quantity controls in profile updates and direct walk-in admissions.
- Hospital registration/login now retrieves the complete authenticated hospital snapshot before the first dashboard render, so existing pending referrals are not hidden behind a temporary empty dashboard state.
- Added automatic pending-referral detection, an in-app action-required alert, a highlighted pending referral card, last-synchronised indicator and manual **Refresh requests** control. This is an in-app dashboard alert, not an external SMS/email/push service.
- Added clearer ambulance-side explanations when a referral cannot be sent: external map listings are identified as unconnected, and resource gaps, not-accepting status, limited capacity and stale resources are shown instead of a silent disabled button.
- Removed the unnecessary OSRM dependency from registered-hospital referral delivery. Once patient pickup/intake, fresh accurate crew GPS and hospital eligibility are validated, the request is sent even if road-route geometry/ETA is temporarily unavailable; the UI marks ETA as pending and the accepted hospital leg can retry routing. External map navigation still requires route calculation.
- Added an executable conditional-field UI logic regression test and a test of the shared browser API client's polling while the hospital is already signed in. The test sends a crew referral and verifies the open hospital client receives it without a page reload.
- Added a route-provider outage regression: the hospital still receives and can accept a referral without fabricated road distance, ETA or geometry. Re-ran the entire three-portal lifecycle, patient/crew/hospital snapshots, both handover orders, resource reservation, discharge, repeat request and clean database tests.

## 1.2.1 — patient state restoration and cross-portal regression hardening

- Fixed patient sign-in/page-refresh hydration: an already-active journey is now redrawn immediately from the shared server snapshot even when its status has not changed.
- Rebuilds the patient's transient road-route geometry after refresh for pickup and accepted-hospital legs; the server remains the source of journey/referral/handover state.
- Expanded the end-to-end API test to cover both handover orders: hospital receipt first and crew confirmation first. In either order, the journey remains open until both acknowledgements are present, then the patient sees completion and the ambulance crew is released.
- Re-ran registration rate-limit, conditional quantity field, shared resource reservation, cross-portal status, handover, discharge and clean-database tests.

## 1.2.0 — hospital workflow and cross-portal correction release

- Equipment unit counts and operational-status controls now appear only after the corresponding equipment checkbox is selected; blood-unit counts appear only after a blood group is selected.
- Applied the same conditional quantity behaviour to hospital registration, saved-profile updates and direct walk-in admissions.
- Fixed profile edit restoration so stored equipment and blood-stock selections are correctly rechecked and their quantities are visible when editing an existing hospital account.
- Added explicit multi-unit quantities to walk-in equipment allocations and per-group blood consumption; client and server validate quantities against the latest reported available inventory.
- Reworked hospital-registration rate limiting: invalid and duplicate submissions no longer consume account-creation slots; only successful new hospital accounts count. The server returns `Retry-After` and a human-readable retry message after 15 successful registrations from one client IP in an hour.
- Corrected the shared emergency referral projection so patient and ambulance snapshots change to `received` when hospital staff confirms receipt, without requiring a change to the journey's `arrived` status.
- Patient and ambulance interfaces now refresh/show the hospital receipt acknowledgement before the crew confirms its own handover.
- Expanded integration coverage for invalid-registration retry attempts, successful-registration caps, cross-portal receipt state and multi-unit walk-in allocations.

## 1.1.0 — integrated three-portal build

- Added a hospital portal to the existing shared Node.js application and initial role-selection page.
- Added hospital account registration/authentication using the shared server and password hashing; removed browser-local hospital account storage.
- Added ten public hospital-location references around Warangal, Hanamkonda and Kazipet. (These were removed from the clean-start 1.3.0 release.)
- Hospital registration supports selecting a directory reference, address search, current-device geolocation, map selection and draggable entrance marker. A directory reference must be confirmed as an exact entrance before registration.
- Added hospital resource inventory for bed categories, equipment quantities/operational status, specialties, services and blood units.
- Added resource freshness and accepting/limited/not-accepting hospital status.
- Added registered-hospital resource matching and crew-initiated incoming referrals.
- Added hospital accept/decline, transactional resource reservation, hospital arrival/ambulance tracking, two-party handover and discharge.
- Added direct walk-in admission and discharge with shared bed/equipment/blood accounting.
- Preserved the patient and ambulance portals, including live GPS, pickup marker-before-route fallback, route tracking, patient history and subsequent requests.
- Added integration tests for resource races, referral decline, resource edit invariants, handover, direct admissions and discharge.

## 1.0.1 — assigned patient pickup visibility fix

- Removed the undefined `NO_SHIFT` reference from assigned emergency reconstruction.
- Confirmed that the authenticated crew snapshot retains the patient pickup address and exact coordinates.
- Draws ambulance and patient endpoint markers before the OSRM route request.
- Preserves endpoint markers if road routing is unavailable, with a clear warning and Google Maps navigation fallback.

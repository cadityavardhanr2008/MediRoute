# MediRoute guide

The detailed rules, setup and troubleshooting. For a short overview, read [README.md](README.md).

**Build:** 1.3.7  
**Runtime:** Node.js 20+ (Node.js 22 LTS recommended)  
**Port:** 4173 by default

MediRoute is one Node.js application with three connected portals:

- **Patient** (`/patient/`) — account registration, profile, emergency request (with or without an account), pickup confirmation, live ambulance tracking, hospital destination, notifications and journey history.
- **Ambulance** (`/ambulance/`) — crew registration, availability, device GPS, assigned-patient pickup location, pickup navigation, patient intake, registered-hospital matching, hospital referral, hospital navigation and crew handover.
- **Hospital** (`/hospital/`) — hospital registration and location selection, resource management, incoming referrals, accept/decline, live ambulance tracking, patient receipt, direct walk-in admissions and discharge.

The gateway at `/` links to all three portals. All portals use the same API and persistent data store.

> **Safety boundary:** This is an integrated academic field-test build, not a certified emergency dispatch, clinical decision-support or hospital information system. Do not use it for real emergencies or enter real patient medical records. It does not connect to government dispatch, hospital EHR/HIS systems, verified bed feeds, SMS/WhatsApp delivery or emergency call centres. For an actual emergency, contact local emergency services directly.

## 1. Initial data and hospital directory

There are **no pre-created user accounts or journeys**:

- `patients`: empty
- `crews`: empty
- registered hospital accounts: none
- `emergencies`: empty
- `hospitalReferrals`: empty
- `hospitalAdmissions`: empty

The release database contains **no data records at all**. The server creates `data/mediroute-data.json` on first start with empty arrays for patients, ambulance crews, hospitals, emergencies, hospital referrals and walk-in admissions. There are no seeded hospitals, sample accounts, demo credentials, or pre-filled journeys. Every user and every connected hospital must register through its own portal.

The hospital directory API starts empty and is populated only by hospitals that explicitly create MediRoute accounts. The ambulance portal may separately offer external OpenStreetMap destinations when available; those external listings are not written into the MediRoute database, do not have verified resource information and cannot receive connected MediRoute referrals.

## 2. Main three-portal journey

1. A hospital administrator creates an account, confirms the hospital's map location and enters the actual resource counts that should be used for the field test. The hospital keeps its resource information current and sets its acceptance status.
2. An ambulance crew member creates an account, enables device GPS and sets the unit to **Available**. The server considers only fresh, sufficiently accurate device fixes for dispatch.
3. A patient creates an account, detects or selects a pickup location, confirms the point and submits an emergency request.
4. The server assigns the nearest eligible available crew by straight-line geographical distance. This is not a fastest-road-time dispatch algorithm.
5. The ambulance portal receives the patient's confirmed pickup address and coordinates. It renders the ambulance and patient endpoints immediately, then requests an OSRM road route. If OSRM fails, the endpoints and dashed locator remain visible, with an explicit warning and an external navigation fallback.
6. Both patient and ambulance portals receive the latest shared ambulance position and route estimate. Browser GPS updates are device measurements; a heartbeat does not make an old GPS reading look new.
7. After fresh device GPS reaches the pickup geofence, the crew records the patient intake and requirements.
8. The crew compares connected MediRoute hospitals using a server-calculated compatibility score (reported bed, equipment, service, specialty and blood requirements), then proximity. All operational connected hospitals with fresh resource profiles remain selectable even when some non-bed requirements are missing. The shortlist shows the gaps and the hospital's reported availability. External OpenStreetMap destinations remain an unconnected fallback; they cannot receive or acknowledge a MediRoute referral.
9. The crew can send a referral to any eligible connected hospital, not only the highest-ranked one. Hospital staff explicitly **accept** or **decline**. Acceptance reserves the requested bed and any matching available equipment/blood in one serialized server mutation; missing capabilities are recorded as gaps and require an explicit hospital-staff acknowledgement in the portal. A hospital cannot accept when the requested bed category is unavailable. If a hospital declines, its ID is excluded from that emergency's subsequent matching results and the crew can select another connected hospital or an external destination.
10. After acceptance, the ambulance begins the hospital leg. The patient and crew see the selected destination, latest shared location and route/ETA. The hospital dashboard can see the incoming referral and ambulance approach.
11. The hospital dashboard can receive multiple concurrent referrals. Each request has its own referral/emergency state and resource reservation; multiple requests can be accepted when the hospital has sufficient capacity. The overview and Live Tracking page display all accepted ambulances travelling to that hospital, with A/P/H markers and a selectable patient/crew detail panel. At arrival, the crew confirms handover and hospital staff separately confirms patient receipt. The journey becomes completed only after both confirmations. The hospital's reserved bed/equipment becomes occupied/in use; blood units recorded as used are consumed.
    The hospital receipt acknowledgement is propagated to both patient and ambulance snapshots even though the journey remains at `arrived` until the crew confirms its side; the patient hospital panel and crew action banner refresh on that acknowledgement.
    The patient portal restores an existing active journey from the server after sign-in/page refresh and rebuilds transient route geometry for the current leg.
12. The patient returns to Home and the completed journey remains in History. The ambulance is released for another assignment. The hospital retains the received case until discharge is recorded.

## 3. Hospital form behaviour and registration protection

- Equipment quantity and operational-status controls stay hidden until the matching equipment checkbox is selected. Blood stock has its own eight blood-group quantity controls (A+, A−, B+, B−, AB+, AB−, O+ and O−); it no longer displays or reuses equipment quantity fields. Each blood-unit input stays hidden and disabled until that blood group is selected. The same conditional behaviour is used on initial registration, profile updates and walk-in admission.
- When an administrator opens the update form, existing equipment and blood inventory selections are restored from the saved hospital profile, with the correct quantity fields revealed. Saving without changing those selections no longer silently clears them.
- Walk-in admission supports explicit quantities for reusable equipment and blood units. The form disables choices with no currently available inventory and checks the entered quantities again on the server.
- Hospital registration validates the form before consuming a creation slot. Invalid submissions and duplicate-account attempts do not count against the rate limit. A maximum of 15 successfully created hospital accounts per client IP per hour is allowed; when the limit is reached, the API returns a `Retry-After` value and a readable wait message. The limit is held in server memory and resets when the server process restarts.
- After hospital login or registration, the dashboard loads the complete authenticated snapshot before its first display. While the dashboard is open, incoming referrals are refreshed automatically about every 1.3 seconds; new pending referrals produce a visible in-app alert and an action-required card. A **Refresh requests** control is also available. This is an in-app alert only—not an SMS, email, push notification or sound alert.

## 4. Hospital resources and walk-in admissions

The hospital portal is organized into five focused workspaces in a patient-portal-style left sidebar on desktop (with compact scrollable navigation on smaller screens): Overview, Referrals, Live Tracking, Patients & Admissions, and Hospital & Resources. The Overview shows pending actions, hospital readiness and a compact live map. Live Tracking displays all accepted incoming ambulances together and shows the selected patient's/crew's details beneath the map. Map markers are updated in place; route changes do not repeatedly reset the camera.

The hospital's resource values are shared server-side. The application does **not** automatically know that a person has physically walked into a hospital. Hospital staff must record each walk-in admission in the Hospital portal (or a future authorised HIS integration must send the admission event).

The current rules are:

- **Referral accepted:** the requested bed category, matched equipment and required blood stock are reserved. Available counts decrease immediately.
- **Hospital confirms receipt:** reserved bed/equipment counts become occupied/in-use. Blood used is deducted from stock; unused reserved blood is released.
- **Hospital discharge:** the bed and reusable equipment are released back to available inventory. Blood already used is not returned.
- **Direct walk-in admission:** hospital staff records the case, bed category, selected equipment and blood units used. The same shared inventory is decremented immediately.
- **Direct walk-in discharge:** the allocated bed and reusable equipment are released. Consumed blood is not restored.
- **Resource freshness:** a hospital must update its resource profile within the last 24 hours before it can accept new referrals or record a new walk-in admission.
- **Operational status:** Accepting mode permits concurrent referrals subject to real resource capacity. Limited capacity mode permits one active incoming referral at a time. Not accepting blocks new referrals.
- **Concurrency:** the server serializes mutations and checks availability at acceptance time so two incoming referrals cannot reserve the same final bed/equipment unit, even when multiple requests are accepted concurrently. Pending hospital referral cards are recalculated against the latest inventory snapshot so staff can see when a resource has become available or has been reserved by another case.

These are self-reported operational values in this field-test build. A production system needs a verified hospital identity and an authoritative live integration with the hospital's bed-management/HIS system before treating availability as guaranteed.

### Incoming hospital request troubleshooting

- **The hospital does not appear as a connected facility:** sign into that hospital account and confirm registration was completed on the same running MediRoute server/database being used by the ambulance portal.
- **The Send Hospital Referral button is disabled:** read the explanation under the selected hospital. A mismatch in non-bed requirements no longer blocks sending; the hospital receives the gaps and must explicitly review them before accepting. The button is unavailable when the hospital is marked not accepting, its resource profile is stale, its limited-capacity slot is already occupied, or its connected account/location is not eligible. A hospital cannot accept a referral if the requested bed category has no available capacity.
- **The button is enabled but sending fails:** the crew must have recorded patient pickup and published a fresh, accurate device GPS fix. For a registered MediRoute hospital, a temporary OSRM/road-route outage no longer prevents referral delivery: the hospital still receives the request, while distance/ETA remain pending and the route is recalculated after acceptance. For an external map destination, the route service is still required before starting external navigation.
- **The crew says the referral was sent but the hospital has not seen it:** make sure the hospital portal is signed into the same MediRoute URL and server. The incoming panel polls the server automatically; use **Refresh requests** once to check immediately. A request addressed to an external public map listing cannot appear in a hospital account.

## 5. Requirements

- Node.js 20 or newer (Node.js 22 LTS recommended).
- Chrome, Safari or Firefox.
- Internet access for Leaflet, map tiles, Nominatim address search/reverse geocoding and OSRM road routing.
- HTTPS for real GPS testing on phones and other devices. `localhost` is treated as a secure context by browsers; a plain HTTP LAN address such as `http://192.168.x.x:4173` is not normally permitted to access device geolocation.

The server uses Node.js built-in modules and has no third-party Node runtime dependencies.

## 6. Run locally on your Mac

Open Terminal in the extracted project folder (the folder containing `server.js` and `package.json`):

```bash
node -v
npm test
npm start
```

The server prints these local routes:

```text
http://localhost:4173/
http://localhost:4173/patient/
http://localhost:4173/ambulance/
http://localhost:4173/hospital/
http://localhost:4173/api/health
```

`/api/health` should return JSON with `ok: true` and `schemaVersion: 4`.

### Reset every account and record in a reused data directory

A fresh extracted release already starts empty. The server deliberately does **not** erase an existing database on every startup, because doing so would delete accounts created during normal use. To intentionally wipe a reused local or persistent data directory, first stop the server and back up any records you may need, then run:

```bash
MEDIROUTE_CONFIRM_RESET=YES npm run reset-data
```

For an existing Render persistent disk, run the same command in the service shell with `DATA_DIR=/var/data` set. This destructive command clears all patient, crew, hospital, emergency, referral and admission records. It is never run automatically.

### Recommended local registration order

1. Open `/hospital/` and create the first hospital account. Select its own map location, enter bed capacity and only the equipment, specialties, services and blood stock it actually reports. Keep the resource profile current and set its status to accepting.
2. Repeat hospital registration for at least one alternative hospital. Use deliberately different capabilities to demonstrate compatibility ranking and partial matches.
3. Open `/ambulance/` in a separate browser/device, register a crew account, grant location permission and set the unit Available. Wait for a fresh, accurate GPS fix.
4. Open `/patient/` in another browser/device, register a patient account, confirm a pickup point and submit a fictional test request.
5. After pickup, complete the intake assessment. The ambulance portal should rank all eligible connected hospitals by compatibility first and proximity second. Inspect the displayed missing-resource explanations and send the referral to any eligible connected hospital.
6. In the selected hospital portal, review and accept or decline. A partial match requires an explicit confirmation that qualified staff reviewed the gaps; acceptance is blocked when the requested bed category is unavailable. If declined, verify the hospital disappears from that emergency's refreshed shortlist and another option can be selected.
7. For concurrent tracking, run two separate patient/crew journeys to a hospital that reports enough bed capacity. Accept both referrals and verify both ambulances appear simultaneously in the hospital Overview and Live Tracking pages. Select each marker and inspect the matching patient/crew details.
8. Complete the hospital journey and test both handover confirmations. Inspect the hospital resource dashboard and patient history. In the hospital portal, also test a separate walk-in admission and discharge.

Use fictional account names, phone numbers and medical details. Do not use personal or real patient data.

To use another port:

```bash
PORT=4174 npm start
```

Keep the Node process running while using the site. Stop it with `Control + C`.

## 7. Test from different networks with a temporary HTTPS Cloudflare Quick Tunnel

This is the simplest way to test actual phone GPS before permanent deployment. The Node server and database remain on your Mac; Cloudflare gives the server a temporary public HTTPS URL.

1. Install Cloudflare Tunnel if it is not already installed:

   ```bash
   brew install cloudflared
   ```

2. Terminal window 1 — start MediRoute in the project directory:

   ```bash
   npm start
   ```

3. Terminal window 2 — create the temporary HTTPS tunnel. HTTP/2 is a useful option if the network has UDP/QUIC interruptions:

   ```bash
   cloudflared tunnel --protocol http2 --url http://localhost:4173
   ```

4. Wait for the `https://...trycloudflare.com` URL printed by Cloudflare. Use that exact URL on every device. Do not mix the tunnel URL with `localhost` or a LAN IP.
5. Your friend opens `https://YOUR-TUNNEL/ambulance/` and registers/signs in as crew. You open `https://YOUR-TUNNEL/patient/` and register/sign in as patient. A hospital user opens `https://YOUR-TUNNEL/hospital/` to register/manage the receiving facility.
6. First test `https://YOUR-TUNNEL/api/health` from a phone with Wi-Fi disabled and mobile data enabled. Only continue when it returns `ok: true`.

The Quick Tunnel is temporary and has no uptime guarantee. The URL changes when a new Quick Tunnel is created. Your Mac must remain awake, online and running both Node and `cloudflared`. Anyone who obtains an unprotected URL can reach the application; use fictional data and do not post the URL publicly. Cloudflare supports email allow-list access on Quick Tunnels; consult the current Cloudflare documentation before using it.

## 8. Permanent hosting (do this after local and Cloudflare field tests)

The included `render.yaml` defines one Node web service on Render's free plan. The free plan has no saved disk, so every account and trip is erased when the service restarts or goes to sleep. To keep data, use a paid plan, add a persistent disk mounted at `/var/data` and set `DATA_DIR=/var/data`. This build uses a single-process JSON data store; keep it as one instance and do not scale horizontally. Review current Render pricing before choosing a paid plan.

The later deployment sequence is:

1. Create a **private** GitHub repository.
2. Push this project folder only after reviewing `git status` and `.gitignore`.
3. Connect the repository to Render as a Blueprint.
4. Confirm the `/api/health` health check and a single instance. On a paid plan, also confirm `DATA_DIR=/var/data` and the persistent disk mount.
5. Deploy and test the HTTPS health endpoint and all three portals.

Do not upload an old database file, `.env`, secrets, real patient details or account exports to GitHub. `.gitignore` excludes the runtime JSON store and `.env` files.

## 9. Security and operational limitations

This release includes server-side role checks, scrypt password hashing, per-IP login throttling, bearer-token sessions, request-body size limits, no-store/security response headers, private data-file permissions, serialized atomic JSON writes and a block on direct HTTP access to `/data/`.

It is still a field-test application, not production-hardened healthcare infrastructure:

- Sessions are held in server memory; users sign in again after a server restart.
- The JSON store is suitable only for a single server process and modest controlled testing. It is not a replacement for PostgreSQL/another transactional database under production concurrency or multi-instance hosting.
- Hospital accounts and their resource entries are self-reported. There is no completed identity/licence verification workflow or role-separated hospital staff administration in this release.
- External OpenStreetMap listings are unconnected destinations only; they are not stored as hospital accounts, do not contain live resources and cannot accept a MediRoute referral.
- OSRM provides road-route estimates, not traffic-aware ETAs. Public map, geocoding and routing providers may be rate-limited or unavailable.
- Incoming hospital referrals use authenticated in-app polling and a visible dashboard alert. No SMS, WhatsApp, browser push, email, sound or hospital system notifications are sent by this build.
- No external ambulance fleet, emergency dispatch network, hospital EHR/HIS or admission system is connected.

Before real-world use, the architecture needs a transactional database, persistent/secure session management, stronger operational monitoring and backups, hospital identity verification, audited staff roles, privacy/legal review, authoritative resource integrations, incident procedures and independent safety/security assessment.

## 10. Stop the services

- Stop Cloudflare Tunnel with `Control + C` in its Terminal window.
- Stop MediRoute with `Control + C` in the Node.js Terminal window.

Stopping these processes does not erase the database. To start a clean installation, use a fresh extracted release folder whose `data/mediroute-data.json` contains no user accounts or journeys.

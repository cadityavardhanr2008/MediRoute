# MediRoute

MediRoute connects a patient, an ambulance crew and a hospital on one trip. The patient asks for an ambulance, the nearest free crew gets the call, and the hospital knows who is coming before they arrive.

**Live demo:** https://mediroute-live.onrender.com

The demo is on a free host that goes to sleep after 15 minutes without visitors. The first visit after that takes about a minute to load. Accounts and trips are erased each time it sleeps or restarts, so you may need to sign up again.

> This is a student project. Do not use it in a real emergency. Call your local emergency number. Please use made-up names and numbers in the demo.

![MediRoute home page with the patient, ambulance and hospital portals](screenshots/home.png)

## How a trip works

1. The patient presses **Request ambulance now** and shares their location. They do not need an account.
2. The server picks the nearest free ambulance that has a fresh GPS location.
3. The crew sees the route to the patient. The patient watches the ambulance on a map.
4. After pickup, the crew picks a hospital that has the right bed, equipment and blood, and sends a request.
5. The hospital accepts or declines. If it accepts, the bed is held for that patient.
6. The crew and the hospital each confirm the handover, and the trip is done.

## Screenshots

All names and numbers in these pictures are made up.

| Patient | Ambulance crew | Live tracking |
|---|---|---|
| ![Patient page with the emergency button](screenshots/patient.png) | ![Crew page with the route to the patient](screenshots/crew.png) | ![Patient tracking page](screenshots/tracking.png) |

**Hospital**

![Hospital overview with bed counts and a map](screenshots/hospital.png)

## Run it

You need [Node.js](https://nodejs.org) 20 or newer. There is nothing else to install.

```bash
git clone https://github.com/cadityavardhanr2008/MediRoute.git
cd MediRoute
npm start
```

Open http://localhost:4173. The app starts empty, so sign up in this order:

1. Hospital: register and enter your beds.
2. Ambulance: register, turn on location and set yourself to Available.
3. Patient: request an ambulance.

Use three browser tabs, or three phones. Phones only share GPS over HTTPS, and [GUIDE.md](GUIDE.md) shows how to get an HTTPS link.

Run the tests with:

```bash
npm test
```

## What it is made of

The front end is plain HTML, CSS and JavaScript. The server is a single Node.js file with no packages, and it saves data to a JSON file. Maps come from [Leaflet](https://leafletjs.com) and [OpenStreetMap](https://www.openstreetmap.org), addresses from Nominatim and road routes from OSRM.

| Path | What is there |
|---|---|
| `patient/`, `ambulance/`, `hospital/` | The three portals |
| `server.js` | The server and API |
| `shared-sync.js` | Code all three portals use to talk to the server |
| `gateway.css` | Shared look and feel |
| `tests/` | Automatic tests |

## What it does not do yet

- Nobody checks that a crew or hospital is real. Anyone can sign up as one.
- Guest phone numbers are not verified, so someone could send a fake request.
- "Nearest" means straight-line distance. It does not look at traffic.
- Hospitals type in their own bed counts.
- Everyone has to sign in again when the server restarts.

The detailed rules and troubleshooting are in [GUIDE.md](GUIDE.md). Past changes are in [CHANGELOG.md](CHANGELOG.md).

## Author

[C Aditya Vardhan Reddy](https://github.com/cadityavardhanr2008)

'use strict';

// Intentionally destructive utility for demos that reuse a persistent DATA_DIR.
// It is never run automatically by the application.
const fs = require('node:fs');
const path = require('node:path');

if (process.env.MEDIROUTE_CONFIRM_RESET !== 'YES') {
  console.error('Refusing to erase MediRoute data. Stop the server, back up the data if needed, then run with MEDIROUTE_CONFIRM_RESET=YES.');
  process.exit(1);
}

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const dataFile = path.join(dataDir, 'mediroute-data.json');
const cleanData = {
  schemaVersion: 4,
  patients: [],
  crews: [],
  hospitals: [],
  emergencies: [],
  hospitalReferrals: [],
  hospitalAdmissions: []
};

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(dataFile, `${JSON.stringify(cleanData, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
try {
  fs.chmodSync(dataDir, 0o700);
  fs.chmodSync(dataFile, 0o600);
} catch { /* The deployment filesystem may not implement POSIX permissions. */ }
console.log(`MediRoute data reset completed: ${dataFile}`);
console.log('All patient, crew, hospital, emergency, referral and admission records are now empty.');

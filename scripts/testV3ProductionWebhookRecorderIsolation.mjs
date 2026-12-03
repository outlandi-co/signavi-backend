import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const webhook = readFileSync(
  new URL("../routes/squareWebhook.js", import.meta.url),
  "utf8"
);

const entry = readFileSync(
  new URL("../utils/recordV3ProductionVerifiedEntryIsolated.js", import.meta.url),
  "utf8"
);

const recorder = readFileSync(
  new URL("../utils/recordV3ProductionPaymentTransactionalIsolated.js", import.meta.url),
  "utf8"
);

assert.match(
  webhook,
  /Production V3 payment reconciliation remains disabled/
);

assert.doesNotMatch(
  webhook,
  /recordV3ProductionVerifiedEntryIsolated|recordV3ProductionPaymentTransactionalIsolated/
);

for (const source of [entry, recorder]) {
  assert.match(
    source,
    /process\.env\.NODE_ENV\s*!==\s*["']test["']/
  );
}

console.log("PASS: Production webhook cannot directly invoke isolated recorder");

const tests = [
  "testSmartShippingV3ProductionWebhookHttp.mjs",
  "testV3ProductionVerifiedEntryMongo.mjs",
  "testV3ProductionVerifiedEntryConcurrencyMongo.mjs"
];

const cleanEnvironment = { ...process.env };

for (const name of Object.keys(cleanEnvironment)) {
  if (
    /MONGO|SQUARE.*TOKEN|SQUARE.*SECRET|DATABASE_URL/i.test(name)
  ) {
    delete cleanEnvironment[name];
  }
}

cleanEnvironment.NODE_ENV = "test";

for (const file of tests) {
  console.log(`\n=== ${file} ===`);

  const result = spawnSync(
    process.execPath,
    ["--test", fileURLToPath(new URL(file, import.meta.url))],
    {
      cwd: process.cwd(),
      env: cleanEnvironment,
      encoding: "utf8",
      stdio: "inherit",
      windowsHide: true
    }
  );

  assert.equal(
    result.status,
    0,
    `Regression failed: ${file}`
  );
}

console.log("\nPASS: Combined V3 recording safety regression");
console.log("PRODUCTION WEBHOOK: NO V3 PAYMENT WRITES");
console.log("RECORDER: ISOLATED TEST DATABASE ONLY");

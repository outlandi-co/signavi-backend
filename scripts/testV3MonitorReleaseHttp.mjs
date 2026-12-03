
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";

import { requireAuth } from "../middleware/auth.js";
import notificationRoutes from "../routes/notifications.js";
import PaymentOperation from "../models/SmartShippingV3PaymentOperation.js";

const originalSecret = process.env.JWT_SECRET;
const originalCount = PaymentOperation.countDocuments;
const originalFind = PaymentOperation.find;

let server;
let databaseCalls = 0;

// Generate a temporary secret for local testing only.
process.env.JWT_SECRET = randomBytes(32).toString("hex");

try {
  // Replace database operations with simulated responses.
  PaymentOperation.countDocuments = async (filter) => {
    databaseCalls++;

    assert.deepEqual(filter, {
      environment: "production",
      status: "reconciliation_required"
    });

    return 0;
  };

  PaymentOperation.find = (filter) => {
    databaseCalls++;

    assert.deepEqual(filter, {
      environment: "production",
      status: "reconciliation_required"
    });

    return {
      select() {
        return this;
      },
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      async lean() {
        return [];
      }
    };
  };

  // Create a local Express test server.
  const app = express();

  app.use(
    "/api/notifications",
    requireAuth,
    (req, res, next) => {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Administrator access required"
        });
      }

      return next();
    },
    notificationRoutes
  );

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(
      0,
      "127.0.0.1",
      () => resolve(listener)
    );

    listener.once("error", reject);
  });

  const endpoint =
    `http://127.0.0.1:${server.address().port}` +
    "/api/notifications/v3/reconciliation";

  const tokenFor = (role) =>
    jwt.sign(
      { id: `test-${role}`, role },
      process.env.JWT_SECRET
    );

  // TEST 1: Anonymous access
  const anonymous = await fetch(endpoint);

  assert.equal(anonymous.status, 401);
  assert.equal(databaseCalls, 0);

  console.log("PASS: Anonymous request rejected (401)");

  // TEST 2: Invalid JWT
  const invalid = await fetch(endpoint, {
    headers: {
      Authorization: "Bearer invalid-token"
    }
  });

  assert.equal(invalid.status, 401);
  assert.equal(databaseCalls, 0);

  console.log("PASS: Invalid JWT rejected (401)");

  // TEST 3: Authenticated customer
  const customer = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${tokenFor("customer")}`
    }
  });

  assert.equal(customer.status, 403);
  assert.equal(databaseCalls, 0);

  console.log("PASS: Customer rejected (403)");

  // TEST 4: Authenticated administrator
  const adminHeaders = {
    Authorization: `Bearer ${tokenFor("admin")}`
  };

  const admin = await fetch(endpoint, {
    headers: adminHeaders
  });

  assert.equal(admin.status, 200);

  const body = await admin.json();

  assert.equal(body.success, true);
  assert.equal(
    body.data.totalRequiringReconciliation,
    0
  );
  assert.deepEqual(body.data.operations, []);
  assert.equal(body.data.pagination.hasMore, false);
  assert.equal(databaseCalls, 2);

  console.log("PASS: Administrator authorized (200)");

  // TEST 5: Invalid pagination
  const beforeInvalid = databaseCalls;

  const invalidPage = await fetch(
    `${endpoint}?pageSize=26`,
    { headers: adminHeaders }
  );

  assert.equal(invalidPage.status, 400);
  assert.equal(databaseCalls, beforeInvalid);

  console.log("PASS: Invalid page rejected (400)");

  // TEST 6: Database isolation
  console.log(
    "PASS: Rejected requests avoided database access"
  );

  console.log("\nPASS: HTTP authorization regression");

} finally {
  // Restore all mocked functions.
  PaymentOperation.countDocuments = originalCount;
  PaymentOperation.find = originalFind;

  // Close the temporary server.
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) =>
        error ? reject(error) : resolve()
      );
    });
  }

  // Restore the original JWT configuration.
  if (originalSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalSecret;
  }
}

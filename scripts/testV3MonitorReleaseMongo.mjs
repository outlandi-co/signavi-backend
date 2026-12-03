
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";

import notificationRoutes from "../routes/notifications.js";
import PaymentOperation from "../models/SmartShippingV3PaymentOperation.js";

const makeId = n =>
  new ObjectId(n.toString(16).padStart(24, "0"));

const route = notificationRoutes.stack.find(
  layer =>
    layer.route?.path === "/v3/reconciliation" &&
    layer.route?.methods?.get
);

assert.ok(route, "Reconciliation route missing");

const handler = route.route.stack[0].handle;

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

let mongo;

try {
  mongo = await MongoMemoryServer.create({
    instance: { ip: "127.0.0.1" }
  });

  const uri = mongo.getUri();

  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);

  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 10000
  });

  console.log("PASS: Disposable local MongoDB connected");

  const collection = mongoose.connection.db.collection(
    PaymentOperation.collection.name
  );

  const records = [];

  for (let i = 0; i < 30; i++) {
    records.push({
      _id: makeId(i + 1),
      orderId: `LOCAL-TEST-${i}`,
      environment: "production",
      status: "reconciliation_required",
      updatedAt: new Date(
        Date.UTC(2026, 11, 3, 12, 0, 0) -
        Math.floor(i / 3) * 1000
      ),
      squareDiagnostic: {
        httpStatus: 200
      }
    });
  }

  records.push(
    {
      _id: makeId(101),
      orderId: "EXCLUDE-SANDBOX",
      environment: "sandbox",
      status: "reconciliation_required",
      updatedAt: new Date()
    },
    {
      _id: makeId(102),
      orderId: "EXCLUDE-COMPLETED",
      environment: "production",
      status: "completed",
      updatedAt: new Date()
    },
    {
      _id: makeId(103),
      orderId: "EXCLUDE-PENDING",
      environment: "production",
      status: "pending",
      updatedAt: new Date()
    }
  );

  await collection.insertMany(records);

  await collection.createIndex({
    environment: 1,
    status: 1,
    updatedAt: -1,
    _id: -1
  });

  console.log("PASS: 33 disposable records inserted");
  console.log("PASS: Local compound index created");

  const before = await collection
    .find({})
    .sort({ _id: 1 })
    .toArray();

  assert.equal(before.length, 33);

  const allOrderIds = [];
  const pageSizes = [];
  let cursor = null;
  let pages = 0;

  do {
    const query = { pageSize: "25" };

    if (cursor) {
      query.cursor = cursor;
    }

    const res = mockResponse();

    await handler({ query }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);

    const data = res.body.data;

    assert.equal(data.totalRequiringReconciliation, 30);
    assert.equal(data.pagination.pageSize, 25);

    pageSizes.push(data.operations.length);

    for (const operation of data.operations) {
      assert.equal(
        operation.status,
        "reconciliation_required"
      );

      assert.equal(
        Object.hasOwn(operation, "_id"),
        false
      );

      allOrderIds.push(operation.orderId);
    }

    pages++;
    assert.ok(pages <= 3, "Unexpected pagination loop");

    cursor = data.pagination.nextCursor;
    assert.equal(data.pagination.hasMore, Boolean(cursor));

  } while (cursor);

  assert.equal(pages, 2);
  assert.deepEqual(pageSizes, [25, 5]);
  assert.equal(allOrderIds.length, 30);
  assert.equal(new Set(allOrderIds).size, 30);

  console.log("PASS: Page 1 returned 25 records");
  console.log("PASS: Page 2 returned 5 records");
  console.log("PASS: No duplicates or omissions");

  const expected = await collection
    .find({
      environment: "production",
      status: "reconciliation_required"
    })
    .sort({ updatedAt: -1, _id: -1 })
    .project({ orderId: 1 })
    .toArray();

  assert.deepEqual(
    allOrderIds,
    expected.map(record => record.orderId)
  );

  console.log("PASS: Sandbox and unrelated records excluded");
  console.log("PASS: Deterministic ordering");

  const after = await collection
    .find({})
    .sort({ _id: 1 })
    .toArray();

  assert.deepEqual(after, before);

  console.log("PASS: No stored records modified");
  console.log("\nPASS: MongoDB pagination regression");

} finally {
  await mongoose.disconnect();

  if (mongo) {
    await mongo.stop();
  }
}

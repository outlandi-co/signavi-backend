import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"
import {
  buildV3MonitorPageTestOnly as build,
  encodeV3MonitorCursorTestOnly as encode
} from "../utils/buildV3MonitorCursorTestOnly.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_CURSOR_MONGO_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

if (mongoose.connection.readyState !== 0) {
  throw new Error("EXISTING_MONGODB_CONNECTION_FORBIDDEN")
}

let memory = null

try {
  memory = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger"
    }
  })

  const uri = memory.getUri()

  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(uri)) {
    throw new Error("NON_LOCAL_MONGODB_URI_FORBIDDEN")
  }

  await mongoose.connect(uri, {
    dbName: "signavi_v3_cursor_pagination_test",
    serverSelectionTimeoutMS: 10000
  })

  const { default: Operation } = await import(
    "../models/SmartShippingV3PaymentOperation.js"
  )

  const timestamp = new Date("2026-12-03T00:00:00.000Z")

  const records = []
  const expectedIds = []

  for (let index = 0; index < 30; index++) {
    const orderHex = (3000 + index)
      .toString(16)
      .padStart(24, "0")

    const documentHex = (9000 + index)
      .toString(16)
      .padStart(24, "0")

    expectedIds.push(orderHex)

    records.push({
      _id: new mongoose.Types.ObjectId(documentHex),
      orderId: new mongoose.Types.ObjectId(orderHex),
      environment: "production",
      status: "reconciliation_required",
      idempotencyKey: `v3-cursor-test-${orderHex}`,
      amountCents: 100,
      updatedAt: timestamp,
      createdAt: timestamp,
      paymentUrl: "SENSITIVE_TEST_PAYMENT_URL"
    })
  }

  for (const [index, environment, status] of [
    [0, "sandbox", "reconciliation_required"],
    [1, "production", "pending"],
    [2, "production", "completed"]
  ]) {
    const orderHex = (4000 + index)
      .toString(16)
      .padStart(24, "0")

    records.push({
      _id: new mongoose.Types.ObjectId(
        (10000 + index).toString(16).padStart(24, "0")
      ),
      orderId: new mongoose.Types.ObjectId(orderHex),
      environment,
      status,
      idempotencyKey: `v3-cursor-other-${orderHex}`,
      amountCents: 100,
      createdAt: timestamp,
      updatedAt: timestamp
    })
  }

  await Operation.collection.insertMany(records)

  assert.equal(await Operation.countDocuments({}), 33)

  console.log("PASS: 33 mixed-environment records created")

  const before = JSON.stringify(
    await Operation.find({}).sort({ _id: 1 }).lean()
  )

  async function loadPage(cursor = null) {
    const options = build({
      cursor,
      pageSize: 25
    })

    const fetched = await Operation.find(options.filter)
      .sort(options.sort)
      .limit(options.fetchLimit)
      .lean()

    const hasMore = fetched.length > options.pageSize
    const items = fetched.slice(0, options.pageSize)

    return {
      items,
      hasMore,
      nextCursor: hasMore
        ? encode(items[items.length - 1])
        : null
    }
  }

  const first = await loadPage()

  assert.equal(first.items.length, 25)
  assert.equal(first.hasMore, true)
  assert.equal(typeof first.nextCursor, "string")

  console.log("PASS: First page returns 25 records and cursor")

  const second = await loadPage(first.nextCursor)

  assert.equal(second.items.length, 5)
  assert.equal(second.hasMore, false)
  assert.equal(second.nextCursor, null)

  console.log("PASS: Second page returns remaining five records")

  const all = [...first.items, ...second.items]
  const returnedIds = all.map(
    item => item.orderId.toString()
  )

  assert.equal(all.length, 30)
  assert.equal(new Set(returnedIds).size, 30)

  assert.deepEqual(
    returnedIds,
    [...expectedIds].reverse()
  )

  console.log("PASS: All 30 records retrieved in stable order")
  console.log("PASS: No duplicate or missing records")

  for (const item of all) {
    assert.equal(item.environment, "production")
    assert.equal(item.status, "reconciliation_required")
    assert.equal(
      item.updatedAt.toISOString(),
      timestamp.toISOString()
    )
  }

  console.log("PASS: Identical timestamps handled by _id")
  console.log("PASS: Sandbox and unrelated statuses excluded")

  for (const invalid of [
    "",
    "not-a-cursor",
    "!",
    "a".repeat(257)
  ]) {
    assert.throws(
      () => build({ cursor: invalid }),
      /INVALID_V3_MONITOR_CURSOR/
    )
  }

  console.log("PASS: Invalid cursors rejected before query")

  const after = JSON.stringify(
    await Operation.find({}).sort({ _id: 1 }).lean()
  )

  assert.equal(after, before)

  console.log("PASS: MongoDB records unchanged")
  console.log("V3 MONITOR CURSOR MONGODB: PASSED")
  console.log("DATABASE: DISPOSABLE LOCAL REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await mongoose.disconnect()

  if (memory) {
    await memory.stop()
  }
}
import assert from "node:assert/strict"
import { mock } from "node:test"
import mongoose from "mongoose"
import express from "express"
import jwt from "jsonwebtoken"
import { MongoMemoryReplSet } from "mongodb-memory-server"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_MONITOR_LIMIT_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

if (mongoose.connection.readyState !== 0) {
  throw new Error("EXISTING_MONGODB_CONNECTION_FORBIDDEN")
}

const originalSecret = process.env.JWT_SECRET
process.env.JWT_SECRET = "isolated-v3-monitor-limit-test-secret"

let memory = null
let server = null
let alertCalls = 0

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
    dbName: "signavi_v3_monitor_limit_test",
    serverSelectionTimeoutMS: 10000
  })

  const { default: Operation } = await import(
    "../models/SmartShippingV3PaymentOperation.js"
  )

  const { requireAuth } = await import(
    "../middleware/auth.js"
  )

  mock.module(
    new URL("../utils/createV3ReconciliationAlert.js", import.meta.url).href,
    {
      namedExports: {
        async createV3ReconciliationAlert() {
          alertCalls++
          throw new Error("ALERT_WRITE_FORBIDDEN")
        }
      }
    }
  )

  mock.module(
    new URL("../models/Notification.js", import.meta.url).href,
    {
      defaultExport: {
        find() {
          throw new Error("NOTIFICATION_READ_FORBIDDEN")
        }
      }
    }
  )

  const { default: routes } = await import(
    "../routes/notifications.js"
  )

  const productionIds = []

  for (let index = 0; index < 30; index++) {
    const id = (1000 + index).toString(16).padStart(24, "0")
    productionIds.push(id)

    await Operation.create({
      orderId: new mongoose.Types.ObjectId(id),
      environment: "production",
      status: "reconciliation_required",
      idempotencyKey: `v3-monitor-limit-${id}`,
      amountCents: 100,
      paymentUrl: "SENSITIVE_PAYMENT_URL",
      lastError: "SENSITIVE_INTERNAL_ERROR"
    })
  }

  for (const [number, environment, status] of [
    [2001, "sandbox", "reconciliation_required"],
    [2002, "production", "pending"],
    [2003, "production", "completed"]
  ]) {
    const id = number.toString(16).padStart(24, "0")

    await Operation.create({
      orderId: new mongoose.Types.ObjectId(id),
      environment,
      status,
      idempotencyKey: `v3-monitor-limit-${id}`,
      amountCents: 100
    })
  }

  assert.equal(await Operation.countDocuments({}), 33)

  console.log("PASS: 33 mixed-status records created")

  const before = JSON.stringify(
    await Operation.find({}).sort({ orderId: 1 }).lean()
  )

  const app = express()

  app.use(
    "/api/notifications",
    requireAuth,
    (req, res, next) => {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Administrator access required"
        })
      }

      next()
    },
    routes
  )

  server = app.listen(0, "127.0.0.1")

  await new Promise((resolve, reject) => {
    if (server.listening) return resolve()
    server.once("listening", resolve)
    server.once("error", reject)
  })

  const token = jwt.sign(
    { id: "synthetic-v3-admin", role: "admin" },
    process.env.JWT_SECRET,
    { expiresIn: "5m" }
  )

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}` +
      "/api/notifications/v3/reconciliation",
    {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  )

  assert.equal(response.status, 200)

  const body = await response.json()
  assert.equal(body.success, true)
  assert.equal(body.data.totalRequiringReconciliation, 30)

  console.log("PASS: Total correctly reports all 30 production cases")

  const returned = body.data.operations

  assert.equal(returned.length, 25)

  const allowedIds = new Set(productionIds)
  const returnedIds = returned.map(item => item.orderId)

  assert.equal(new Set(returnedIds).size, 25)

  for (const item of returned) {
    assert.equal(allowedIds.has(item.orderId), true)
    assert.equal(item.status, "reconciliation_required")
  }

  console.log("PASS: Response limited to 25 unique cases")
  console.log("PASS: Sandbox and other statuses excluded")

  assert.equal(body.data.pagination.pageSize, 25)
  assert.equal(body.data.pagination.hasMore, true)
  assert.equal(
    typeof body.data.pagination.nextCursor,
    "string"
  )

  console.log("PASS: First HTTP page exposes next cursor")

  const secondUrl =
    `http://127.0.0.1:${server.address().port}` +
    "/api/notifications/v3/reconciliation" +
    "?cursor=" +
    encodeURIComponent(body.data.pagination.nextCursor)

  const secondResponse = await fetch(secondUrl, {
    headers: {
      Authorization: `Bearer ${token}`
    }
  })

  assert.equal(secondResponse.status, 200)

  const secondBody = await secondResponse.json()

  assert.equal(secondBody.success, true)
  assert.equal(
    secondBody.data.totalRequiringReconciliation,
    30
  )
  assert.equal(secondBody.data.operations.length, 5)
  assert.equal(secondBody.data.pagination.hasMore, false)
  assert.equal(secondBody.data.pagination.nextCursor, null)

  console.log("PASS: Second HTTP page returns five records")
  console.log("PASS: Total remains 30 on both pages")

  const allIds = [
    ...body.data.operations,
    ...secondBody.data.operations
  ].map(item => item.orderId)

  assert.equal(allIds.length, 30)
  assert.equal(new Set(allIds).size, 30)
  assert.deepEqual(
    new Set(allIds),
    new Set(productionIds)
  )

  console.log("PASS: All 30 records accessible over HTTP")
  console.log("PASS: No duplicate or missing records")

  const secondSerialized = JSON.stringify(secondBody)

  for (const secret of [
    "SENSITIVE_PAYMENT_URL",
    "SENSITIVE_INTERNAL_ERROR",
    "signavi-v3-monitor-limit"
  ]) {
    assert.equal(secondSerialized.includes(secret), false)
  }

  console.log("PASS: Second-page sensitive fields excluded")


  const serialized = JSON.stringify(body)

  assert.equal(serialized.includes("SENSITIVE_PAYMENT_URL"), false)
  assert.equal(serialized.includes("SENSITIVE_INTERNAL_ERROR"), false)

  console.log("PASS: Sensitive fields excluded")

  const after = JSON.stringify(
    await Operation.find({}).sort({ orderId: 1 }).lean()
  )

  assert.equal(after, before)
  assert.equal(alertCalls, 0)

  console.log("PASS: All database records unchanged")
  console.log("PASS: No notification writes invoked")
  console.log("V3 PRODUCTION MONITOR LIMIT TEST: PASSED")
  console.log("DATABASE: DISPOSABLE LOCAL REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  if (server) {
    await new Promise(resolve => server.close(resolve))
  }

  await mongoose.disconnect()

  if (memory) {
    await memory.stop()
  }

  if (originalSecret === undefined) {
    delete process.env.JWT_SECRET
  } else {
    process.env.JWT_SECRET = originalSecret
  }
}
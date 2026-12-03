import assert from "node:assert/strict"
import { mock } from "node:test"
import mongoose from "mongoose"
import express from "express"
import jwt from "jsonwebtoken"
import { MongoMemoryReplSet } from "mongodb-memory-server"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_MONITOR_MONGO_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

if (mongoose.connection.readyState !== 0) {
  throw new Error("EXISTING_MONGODB_CONNECTION_FORBIDDEN")
}

const originalSecret = process.env.JWT_SECRET
process.env.JWT_SECRET = "isolated-v3-mongo-monitor-test-secret"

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
    dbName: "signavi_v3_monitor_isolation_test",
    serverSelectionTimeoutMS: 10000
  })

  const { default: Operation } = await import(
    "../models/SmartShippingV3PaymentOperation.js"
  )

  const { requireAuth } = await import(
    "../middleware/auth.js"
  )

  // Prevent notification-writing services from being loaded.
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

  const { default: notificationRoutes } = await import(
    "../routes/notifications.js"
  )

  const ids = [
    "507f191e810c19729de86611",
    "507f191e810c19729de86612",
    "507f191e810c19729de86613",
    "507f191e810c19729de86614"
  ]

  const cases = [
    ["production", "reconciliation_required"],
    ["sandbox", "reconciliation_required"],
    ["production", "pending"],
    ["production", "completed"]
  ]

  for (let i = 0; i < cases.length; i++) {
    const [environment, status] = cases[i]

    await Operation.create({
      orderId: new mongoose.Types.ObjectId(ids[i]),
      environment,
      status,
      idempotencyKey: `signavi-v3-test-isolation-${ids[i]}`,
      amountCents: 100,
      paymentUrl: "SENSITIVE_PAYMENT_URL",
      lastError: "SENSITIVE_INTERNAL_ERROR",
      squareDiagnostic: {
        outcomeKnown: false,
        httpStatus: 503
      }
    })
  }

  const before = JSON.stringify(
    await Operation.find({})
      .sort({ orderId: 1 })
      .lean()
  )

  assert.equal(await Operation.countDocuments({}), 4)

  console.log("PASS: Four mixed-environment records created")

  const app = express()
  app.use(express.json())

  app.use(
    "/api/notifications",
    requireAuth,
    (req, res, next) => {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Administrator access required"
        })
      }

      return next()
    },
    notificationRoutes
  )

  server = app.listen(0, "127.0.0.1")

  await new Promise((resolve, reject) => {
    if (server.listening) return resolve()
    server.once("listening", resolve)
    server.once("error", reject)
  })

  const url =
    `http://127.0.0.1:${server.address().port}` +
    "/api/notifications/v3/reconciliation"

  const tokenFor = role =>
    jwt.sign(
      { id: "synthetic-v3-user", role },
      process.env.JWT_SECRET,
      { expiresIn: "5m" }
    )

  async function request(token) {
    const response = await fetch(url, {
      headers: token
        ? { Authorization: `Bearer ${token}` }
        : {}
    })

    return {
      status: response.status,
      body: await response.json()
    }
  }

  const anonymous = await request(null)
  assert.equal(anonymous.status, 401)

  const customer = await request(tokenFor("customer"))
  assert.equal(customer.status, 403)

  console.log("PASS: Real router authorization enforced")

  const admin = await request(tokenFor("admin"))

  assert.equal(admin.status, 200)
  assert.equal(admin.body.success, true)

  const data = admin.body.data

  assert.equal(data.totalRequiringReconciliation, 1)
  assert.equal(data.operations.length, 1)
  assert.equal(data.operations[0].orderId, ids[0])
  assert.equal(
    data.operations[0].status,
    "reconciliation_required"
  )

  console.log("PASS: Production reconciliation record returned")
  console.log("PASS: Sandbox reconciliation record excluded")
  console.log("PASS: Pending and completed records excluded")
  console.log("PASS: Count matches returned records")

  const output = JSON.stringify(admin.body)

  for (const secret of [
    "SENSITIVE_PAYMENT_URL",
    "SENSITIVE_INTERNAL_ERROR",
    "signavi-v3-test-isolation"
  ]) {
    assert.equal(output.includes(secret), false)
  }

  console.log("PASS: Sensitive payment fields excluded")

  const after = JSON.stringify(
    await Operation.find({})
      .sort({ orderId: 1 })
      .lean()
  )

  assert.equal(after, before)
  assert.equal(alertCalls, 0)

  console.log("PASS: MongoDB records unchanged")
  console.log("PASS: No alert creation attempted")
  console.log("PRODUCTION MONITOR MONGODB ISOLATION: PASSED")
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
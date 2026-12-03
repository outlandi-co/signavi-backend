import assert from "node:assert/strict"
import express from "express"
import jwt from "jsonwebtoken"
import { requireAuth } from "../middleware/auth.js"
import {
  formatV3RecoveryAdminResponseTestOnly as format
} from "../utils/formatV3RecoveryAdminResponseTestOnly.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_HTTP_BOUNDARY_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

const previousSecret = process.env.JWT_SECRET
process.env.JWT_SECRET =
  "isolated-v3-recovery-http-boundary-test-secret"

const orderId = "507f191e810c19729de86602"

const caseRecord = {
  orderId,
  classification: "inconsistent_records",
  reason: "RECORD_MISSING",
  customerPaymentConfirmed: false,
  databaseWriteAuthorized: false,
  squareCreationAuthorized: false,
  retryAuthorized: false,
  guestToken: "SENSITIVE_GUEST_TOKEN",
  paymentUrl: "SENSITIVE_PAYMENT_URL",
  idempotencyKey: "SENSITIVE_IDEMPOTENCY_KEY"
}

const completeInventory = {
  coverageComplete: true,
  authoritativeSquareEvidence: false,
  databaseWriteAuthorized: false,
  squareCreationAuthorized: false,
  retryAuthorized: false,
  sourceTotals: {
    reservations: 3,
    operations: 3
  },
  returned: 1,
  items: [caseRecord]
}

let mode = "complete"
let handlerCalls = 0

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
  }
)

app.get(
  "/api/notifications/v3/recovery-preview",
  async (_req, res) => {
    handlerCalls++

    try {
      if (mode === "error") {
        throw new Error("SYNTHETIC_DATABASE_READ_FAILED")
      }

      const inventory =
        mode === "incomplete"
          ? {
              ...completeInventory,
              coverageComplete: false,
              coverageReason: "INCOMPLETE_SOURCE_COVERAGE",
              returned: 0,
              items: []
            }
          : completeInventory

      return res.status(200).json(format(inventory))
    } catch {
      return res.status(503).json({
        success: false,
        message: "Recovery inventory unavailable"
      })
    }
  }
)

const server = app.listen(0, "127.0.0.1")

try {
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve()
    server.once("listening", resolve)
    server.once("error", reject)
  })

  const address = server.address()
  const base =
    `http://127.0.0.1:${address.port}` +
    "/api/notifications/v3/recovery-preview"

  const tokenFor = role =>
    jwt.sign(
      { role, id: "synthetic-v3-test-user" },
      process.env.JWT_SECRET,
      { expiresIn: "5m" }
    )

  async function request(token) {
    const headers = token
      ? { Authorization: `Bearer ${token}` }
      : {}

    const response = await fetch(base, { headers })
    const body = await response.json()

    return {
      status: response.status,
      body
    }
  }

  const anonymous = await request(null)
  assert.equal(anonymous.status, 401)
  assert.equal(handlerCalls, 0)
  console.log("PASS: Anonymous request rejected with 401")

  const invalid = await request("invalid-jwt")
  assert.equal(invalid.status, 401)
  assert.equal(handlerCalls, 0)
  console.log("PASS: Invalid JWT rejected with 401")

  const customer = await request(tokenFor("customer"))
  assert.equal(customer.status, 403)
  assert.equal(handlerCalls, 0)
  console.log("PASS: Customer request rejected with 403")

  const adminToken = tokenFor("admin")

  const successful = await request(adminToken)
  assert.equal(successful.status, 200)
  assert.equal(handlerCalls, 1)
  assert.equal(successful.body.success, true)
  assert.equal(successful.body.data.coverageComplete, true)
  assert.equal(successful.body.data.cases.length, 1)
  assert.equal(
    successful.body.data.cases[0].classification,
    "inconsistent_records"
  )

  const serialized = JSON.stringify(successful.body)

  for (const secret of [
    "SENSITIVE_GUEST_TOKEN",
    "SENSITIVE_PAYMENT_URL",
    "SENSITIVE_IDEMPOTENCY_KEY"
  ]) {
    assert.equal(serialized.includes(secret), false)
  }

  console.log("PASS: Administrator receives allowlisted response")

  mode = "incomplete"

  const incomplete = await request(adminToken)
  assert.equal(incomplete.status, 200)
  assert.equal(incomplete.body.data.coverageComplete, false)
  assert.equal(
    incomplete.body.data.warning,
    "INCOMPLETE_SOURCE_COVERAGE"
  )
  assert.deepEqual(incomplete.body.data.cases, [])

  console.log("PASS: Incomplete scan returns no cases")

  mode = "error"

  const failed = await request(adminToken)
  assert.equal(failed.status, 503)
  assert.equal(failed.body.success, false)
  assert.equal(
    JSON.stringify(failed.body).includes(
      "SYNTHETIC_DATABASE_READ_FAILED"
    ),
    false
  )

  console.log("PASS: Database error returns sanitized 503")

  assert.equal(handlerCalls, 3)

  console.log("PASS: Unauthorized users never reached handler")
  console.log("V3 RECOVERY ADMIN HTTP BOUNDARY: PASSED")
  console.log("DATABASE: NO CONNECTION")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await new Promise(resolve => server.close(resolve))

  if (previousSecret === undefined) {
    delete process.env.JWT_SECRET
  } else {
    process.env.JWT_SECRET = previousSecret
  }
}
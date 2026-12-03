import assert from "node:assert/strict"
import { mock } from "node:test"
import express from "express"
import jwt from "jsonwebtoken"
import { requireAuth } from "../middleware/auth.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_ROUTER_HTTP_TEST_FORBIDDEN")
}
process.env.NODE_ENV = "test"

const previousSecret = process.env.JWT_SECRET
process.env.JWT_SECRET = "isolated-v3-actual-router-test-secret"

let countCalls = 0
let findCalls = 0
let alertCalls = 0
let readFailure = false

const id = "507f191e810c19729de86602"

const operations = [{
  orderId: id,
  status: "reconciliation_required",
  updatedAt: new Date("2026-12-03T00:00:00Z"),
  squareDiagnostic: {
    outcomeKnown: false,
    httpStatus: 503,
    requestBody: "SENSITIVE_RAW_PAYMENT_DATA"
  },
  guestToken: "SENSITIVE_GUEST_TOKEN",
  paymentUrl: "SENSITIVE_PAYMENT_URL",
  idempotencyKey: "SENSITIVE_IDEMPOTENCY_KEY"
}]

const operationModel = {
  async countDocuments(filter) {
    countCalls++

    assert.deepEqual(filter, {
      environment: "production",
      status: "reconciliation_required"
    })
    assert.equal(Object.hasOwn(filter, "$or"), false)

    if (readFailure) {
      throw new Error("SYNTHETIC_DATABASE_FAILURE")
    }

    return operations.length
  },

  find(filter) {
    findCalls++

    assert.deepEqual(filter, {
      environment: "production",
      status: "reconciliation_required"
    })

    const chain = {
      select(fields) {
        assert.equal(
          fields,
          "orderId status updatedAt squareDiagnostic"
        )
        return chain
      },
      sort(sort) {
        assert.deepEqual(sort, { updatedAt: -1, _id: -1 })
        return chain
      },
      limit(limit) {
        assert.equal(limit, 26)
        return chain
      },
      async lean() {
        if (readFailure) {
          throw new Error("SYNTHETIC_DATABASE_FAILURE")
        }

        return operations
      }
    }

    return chain
  }
}

// Mock before importing the actual notifications router.
mock.module(
  new URL("../models/SmartShippingV3PaymentOperation.js", import.meta.url).href,
  { defaultExport: operationModel }
)

mock.module(
  new URL("../models/Notification.js", import.meta.url).href,
  {
    defaultExport: {
      find() {
        throw new Error("UNEXPECTED_NOTIFICATION_READ")
      }
    }
  }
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

const { default: notificationRoutes } =
  await import("../routes/notifications.js")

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

const server = app.listen(0, "127.0.0.1")

try {
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve()
    server.once("listening", resolve)
    server.once("error", reject)
  })

  const base = `http://127.0.0.1:${server.address().port}`
  const url = base + "/api/notifications/v3/reconciliation"

  const tokenFor = role =>
    jwt.sign(
      { id: "synthetic-v3-user", role },
      process.env.JWT_SECRET,
      { expiresIn: "5m" }
    )

  async function request(path, { token, method = "GET" } = {}) {
    const response = await fetch(path, {
      method,
      headers: token
        ? { Authorization: `Bearer ${token}` }
        : {}
    })

    return {
      status: response.status,
      body: await response.json()
    }
  }

  const anonymous = await request(url)
  assert.equal(anonymous.status, 401)
  assert.equal(countCalls, 0)
  assert.equal(findCalls, 0)

  console.log("PASS: Actual router rejects anonymous GET")

  const customer = await request(url, {
    token: tokenFor("customer")
  })

  assert.equal(customer.status, 403)
  assert.equal(countCalls, 0)
  assert.equal(findCalls, 0)

  console.log("PASS: Actual router rejects customer GET")

  const adminToken = tokenFor("admin")

  const admin = await request(url, {
    token: adminToken
  })

  assert.equal(admin.status, 200)
  assert.equal(admin.body.success, true)
  assert.equal(
    admin.body.data.totalRequiringReconciliation,
    1
  )
  assert.equal(admin.body.data.operations.length, 1)
  assert.equal(
    admin.body.data.operations[0].diagnostic.httpStatus,
    503
  )

  assert.deepEqual(admin.body.data.pagination, {
    pageSize: 25,
    hasMore: false,
    nextCursor: null
  })

  console.log("PASS: Actual router returns pagination metadata")

  const serialized = JSON.stringify(admin.body)

  for (const sensitive of [
    "SENSITIVE_RAW_PAYMENT_DATA",
    "SENSITIVE_GUEST_TOKEN",
    "SENSITIVE_PAYMENT_URL",
    "SENSITIVE_IDEMPOTENCY_KEY"
  ]) {
    assert.equal(serialized.includes(sensitive), false)
  }

  console.log("PASS: Actual router returns sanitized admin GET")

  const callsBeforeUnauthorizedPost = alertCalls

  const anonymousPost = await request(
    url + "/alert",
    { method: "POST" }
  )

  assert.equal(anonymousPost.status, 401)

  const customerPost = await request(
    url + "/alert",
    {
      method: "POST",
      token: tokenFor("customer")
    }
  )

  assert.equal(customerPost.status, 403)
  assert.equal(alertCalls, callsBeforeUnauthorizedPost)

  console.log("PASS: Unauthorized POST cannot reach alert service")

  for (const invalid of [
    "?pageSize=26",
    "?pageSize=0",
    "?cursor=invalid",
    "?environment=sandbox"
  ]) {
    const invalidResponse = await request(url + invalid, {
      token: adminToken
    })

    assert.equal(invalidResponse.status, 400)
    assert.equal(invalidResponse.body.success, false)
  }

  console.log("PASS: Invalid pagination queries rejected")

  readFailure = true

  const failure = await request(url, {
    token: adminToken
  })

  // Existing production router returns 500, not 503.
  assert.equal(failure.status, 500)
  assert.equal(failure.body.success, false)

  assert.equal(
    JSON.stringify(failure.body).includes(
      "SYNTHETIC_DATABASE_FAILURE"
    ),
    false
  )

  console.log("PASS: Actual router sanitizes database failure")

  assert.equal(alertCalls, 0)

  console.log("PASS: No alert writes invoked")
  console.log("ACTUAL V3 NOTIFICATIONS ROUTER HTTP: PASSED")
  console.log("DATABASE: MOCKED READS ONLY")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await new Promise(resolve => server.close(resolve))

  if (previousSecret === undefined) {
    delete process.env.JWT_SECRET
  } else {
    process.env.JWT_SECRET = previousSecret
  }
}
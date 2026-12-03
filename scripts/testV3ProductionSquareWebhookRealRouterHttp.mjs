import test, { mock } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import http from "node:http"
import https from "node:https"

process.env.NODE_ENV = "test"
process.env.SQUARE_ENVIRONMENT = "production"
process.env.SQUARE_WEBHOOK_SIGNATURE_KEY =
  "isolated-real-router-signature-key"
process.env.SQUARE_WEBHOOK_URL =
  "https://isolated.invalid/square-webhook"

delete process.env.MONGO_URI
delete process.env.MONGODB_URI
delete process.env.SQUARE_ACCESS_TOKEN
delete process.env.SQUARE_TOKEN

// Never inherit actual Square production credentials.
delete process.env.SQUARE_PRODUCTION_ACCESS_TOKEN
delete process.env.SQUARE_PRODUCTION_LOCATION_ID

// A synthetic token is permitted only inside the isolated test.
// No completed-payment HTTP request is enabled yet.


let activeSquareReference = "signavi-v3-invalid-reference"
const squareCalls = []

// Synthetic credentials only; never inherit real credentials.
process.env.SQUARE_PRODUCTION_ACCESS_TOKEN =
  "synthetic-test-token"
process.env.SQUARE_PRODUCTION_LOCATION_ID =
  "synthetic-test-location"

// Installed before dynamically importing the actual webhook.
mock.module("node-fetch", {
  exports: {
    default: async (url, options = {}) => {
      squareCalls.push(url)

      assert.equal(
        options.headers?.Authorization,
        "Bearer synthetic-test-token"
      )

      if (
        url ===
        "https://connect.squareup.com/v2/payments/synthetic-completed-payment"
      ) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            payment: {
              id: "synthetic-completed-payment",
              status: "COMPLETED",
              order_id: "synthetic-square-order",
              location_id: "synthetic-test-location",
              amount_money: {
                amount: 100,
                currency: "USD"
              }
            }
          })
        }
      }

      if (
        url ===
        "https://connect.squareup.com/v2/orders/synthetic-square-order"
      ) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            order: {
              id: "synthetic-square-order",
              reference_id: activeSquareReference,
              location_id: "synthetic-test-location",
              total_money: {
                amount: 100,
                currency: "USD"
              }
            }
          })
        }
      }

      throw new Error(
        "UNEXPECTED_SYNTHETIC_SQUARE_REQUEST"
      )
    }
  }
})

test("real Square webhook rejects unsafe requests without writes", {
  timeout: 120000
}, async () => {
  const originalFetch = globalThis.fetch
  const originalHttpRequest = http.request
  const originalHttpsRequest = https.request
  const originalHttpGet = http.get
  const originalHttpsGet = https.get

  const externalAttempts = []

  function checkHost(input) {
    let host = ""

    if (typeof input === "string" || input instanceof URL) {
      host = new URL(input).hostname
    } else {
      host = String(input?.hostname || input?.host || "")
        .split(":")[0]
    }

    if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
      externalAttempts.push(host)
      throw new Error("EXTERNAL_HTTP_BLOCKED")
    }
  }

  globalThis.fetch = (input, ...args) => {
    checkHost(input)
    return originalFetch(input, ...args)
  }

  http.request = function (...args) {
    checkHost(args[0])
    return originalHttpRequest.apply(this, args)
  }

  http.get = function (...args) {
    checkHost(args[0])
    return originalHttpGet.apply(this, args)
  }

  https.request = function (...args) {
    checkHost(args[0])
    return originalHttpsRequest.apply(this, args)
  }

  https.get = function (...args) {
    checkHost(args[0])
    return originalHttpsGet.apply(this, args)
  }

  let replica
  let server
  let mongoose

  try {
    const { default: express } = await import("express")
    ;({ default: mongoose } = await import("mongoose"))

    const { MongoMemoryReplSet } =
      await import("mongodb-memory-server")

    replica = await MongoMemoryReplSet.create({
      replSet: {
        count: 1,
        storageEngine: "wiredTiger"
      }
    })

    const dbName =
      "signavi_webhook_test_" +
      crypto.randomBytes(6).toString("hex")

    await mongoose.connect(replica.getUri(dbName), {
      serverSelectionTimeoutMS: 10000,
      monitorCommands: true
    })

    assert.equal(mongoose.connection.name, dbName)

    const { default: Order } =
      await import("../models/Order.js")

    const { default: squareWebhookRouter } =
      await import("../routes/squareWebhook.js")

    // Complete model initialization before monitoring writes.
    await Promise.all(
      mongoose.modelNames().map(name =>
        mongoose.model(name).init()
      )
    )

    const writes = []
    const writeNames = new Set([
      "insert",
      "update",
      "delete",
      "findAndModify",
      "drop",
      "dropDatabase",
      "commitTransaction"
    ])

    mongoose.connection.getClient().on(
      "commandStarted",
      event => {
        if (writeNames.has(event.commandName)) {
          writes.push(event.commandName)
        }
      }
    )

    const app = express()

    app.use(
      express.raw({ type: "application/json" })
    )

    app.use("/", squareWebhookRouter)

    server = await new Promise((resolve, reject) => {
      const instance =
        app.listen(0, "127.0.0.1", () => resolve(instance))

      instance.once("error", reject)
    })

    const address = server.address()
    assert.ok(address && typeof address !== "string")

    const url =
      `http://127.0.0.1:${address.port}/webhook`

    async function deliver(event, validSignature) {
      const body = JSON.stringify(event)

      const signature = crypto
        .createHmac(
          "sha256",
          process.env.SQUARE_WEBHOOK_SIGNATURE_KEY
        )
        .update(process.env.SQUARE_WEBHOOK_URL, "utf8")
        .update(Buffer.from(body))
        .digest("base64")

      const response = await globalThis.fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-square-hmacsha256-signature":
            validSignature ? signature : "invalid-signature"
        },
        body,
        signal: AbortSignal.timeout(5000)
      })

      return response.status
    }

    const completed = {
      type: "payment.updated",
      data: {
        object: {
          payment: {
            id: "isolated-payment",
            status: "COMPLETED"
          }
        }
      }
    }

    assert.equal(await deliver(completed, false), 401)
    console.log("PASS: Real router rejects invalid HMAC")

    assert.equal(
      await deliver({ type: "inventory.updated" }, true),
      200
    )
    console.log("PASS: Real router ignores unrelated event")

    const incomplete = {
      type: "payment.updated",
      data: {
        object: {
          payment: {
            id: "isolated-incomplete",
            status: "PENDING"
          }
        }
      }
    }

    assert.equal(await deliver(incomplete, true), 200)
    console.log("PASS: Real router ignores incomplete payment")

    // A signed completed payment must use the synthetic
    // Square transport and fail closed on an invalid V3 reference.
    const completedBefore = squareCalls.length

    const completedEvent = {
      type: "payment.updated",
      data: {
        object: {
          payment: {
            id: "synthetic-completed-payment",
            status: "COMPLETED"
          }
        }
      }
    }

    assert.equal(await deliver(completedEvent, true), 200)

    assert.deepEqual(
      squareCalls.slice(completedBefore),
      [
        "https://connect.squareup.com/v2/payments/synthetic-completed-payment",
        "https://connect.squareup.com/v2/orders/synthetic-square-order"
      ]
    )

    console.log(
      "PASS: Completed Square HTTP event isolated"
    )

    assert.equal(await deliver(completedEvent, true), 200)

    assert.equal(
      squareCalls.length,
      completedBefore + 4
    )

    console.log(
      "PASS: Duplicate completed event remains fail-closed"
    )



    // Valid V3 payment fixture in disposable MongoDB.
    const { default: Reservation } = await import(
      "../models/SmartShippingV3ProductionPurchaseReservation.js"
    )

    const { default: PaymentOperation } = await import(
      "../models/SmartShippingV3PaymentOperation.js"
    )

    const {
      createV3SquareSafeCheckoutReference
    } = await import(
      "../utils/smartShippingV3CheckoutReference.js"
    )

    await Promise.all([
      Reservation.init(),
      PaymentOperation.init()
    ])

    const orderId = new mongoose.Types.ObjectId()
    const id = orderId.toHexString()

    const purchaseKey =
      "signavi-v3-production-purchase-" + id

    const reference =
      createV3SquareSafeCheckoutReference({ orderId: id })

    await Order.create({
      _id: orderId,
      customerName: "V3 Webhook Test Customer",
      email: "v3-webhook-test@example.com",
      status: "payment_required",
      paymentStatus: "unpaid",
      squareEnvironment: "production",
      squareExpectedAmountCents: 100,
      currency: "USD",
      squarePaymentId: "",
      squareOrderId: "",
      squarePaymentLinkId: "",
      paymentUrl: ""
    })

    await Reservation.create({
      environment: "production",
      orderId,
      purchaseKey,
      idempotencyKey: purchaseKey,
      claimedByDocumentType: "order",
      claimedByDocumentId: orderId,
      status: "claim_pending",
      attemptClaimedAt: new Date()
    })

    await PaymentOperation.create({
      environment: "production",
      orderId,
      idempotencyKey: purchaseKey,
      checkoutReferenceId: reference,
      amountCents: 100,
      status: "reconciliation_required",
      squareCreationAttemptClaimedAt: new Date(),
      requestOwner: "real-router-test-owner",
      squareOrderId: "synthetic-square-order",
      squarePaymentLinkId: "synthetic-link",
      paymentUrl: "https://square.link/u/synthetic"
    })

    const readState = async () => ({
      order: await Order.findById(orderId).lean(),
      reservation: await Reservation.findOne({
        environment: "production",
        orderId,
        purchaseKey
      }).lean(),
      operation: await PaymentOperation.findOne({
        environment: "production",
        orderId,
        idempotencyKey: purchaseKey
      }).lean()
    })

    const before = await readState()

    assert.ok(before.order)
    assert.ok(before.reservation)
    assert.ok(before.operation)

    assert.equal(before.order.paymentStatus, "unpaid")
    assert.equal(before.reservation.status, "claim_pending")
    assert.equal(
      before.operation.status,
      "reconciliation_required"
    )

    // Verify the fixture independently of HTTP delivery.
    const {
      verifyV3ProductionWebhookPaymentBinding
    } = await import(
      "../utils/smartShippingV3ProductionWebhookPaymentBinding.js"
    )

    const binding = verifyV3ProductionWebhookPaymentBinding({
      order: before.order,
      operation: before.operation,
      payment: {
        id: "synthetic-completed-payment",
        status: "COMPLETED",
        order_id: "synthetic-square-order",
        location_id: "synthetic-test-location",
        amount_money: { amount: 100, currency: "USD" }
      },
      squareOrder: {
        id: "synthetic-square-order",
        reference_id: reference,
        location_id: "synthetic-test-location",
        total_money: { amount: 100, currency: "USD" }
      },
      expectedLocationId: "synthetic-test-location"
    })

    assert.equal(binding.bindingVerified, true)
    assert.equal(binding.exactPaidReplay, false)
    assert.equal(binding.databaseWriteAuthorized, false)

    console.log("PASS: Valid MongoDB fixture binding verified")

    // Switch synthetic Square order to the valid checkout reference.
    activeSquareReference = reference

    // Only monitor writes produced by HTTP delivery,
    // not the explicit test fixture creation.
    writes.length = 0

    const validSquareCallsBefore = squareCalls.length

    assert.equal(await deliver(completedEvent, true), 200)
    assert.equal(await deliver(completedEvent, true), 200)

    assert.equal(
      squareCalls.length - validSquareCallsBefore,
      4
    )

    const after = await readState()

    assert.deepEqual(after, before)
    assert.deepEqual(writes, [])

    assert.equal(after.order.status, "payment_required")
    assert.equal(after.order.paymentStatus, "unpaid")
    assert.equal(
      after.operation.status,
      "reconciliation_required"
    )
    assert.equal(
      after.reservation.status,
      "claim_pending"
    )

    console.log("PASS: Valid V3 three-record HTTP boundary")
    console.log(
      "PASS: Duplicate valid payment preserves durable state"
    )

    assert.deepEqual(externalAttempts, [])
    assert.deepEqual(writes, [])
    assert.equal(await Order.countDocuments({}), 1)

    console.log("PASS: No external HTTP requests")
    console.log("PASS: No MongoDB payment writes")

    // The real HTTP webhook has finished its no-write checks.
    // Invoke the trusted adapter SEPARATELY, in test mode.
    // This is NOT a production webhook recording path.
    assert.equal(process.env.NODE_ENV, "test")
    assert.equal(
      process.env.SQUARE_PRODUCTION_LOCATION_ID,
      "synthetic-test-location"
    )

    const {
      createV3TrustedReconciliationAdapter
    } = await import(
      "../utils/createV3TrustedReconciliationAdapter.js"
    )

    let sdkOrderReads = 0
    let sdkPaymentReads = 0

    const syntheticSquareClient = {
      orders: {
        get: async (request, options) => {
          sdkOrderReads++
          assert.deepEqual(request, {
            orderId: "synthetic-square-order"
          })
          assert.equal(options.maxRetries, 0)

          return {
            order: {
              id: "synthetic-square-order",
              locationId: "synthetic-test-location",
              referenceId: reference,
              totalMoney: {
                amount: 100n,
                currency: "USD"
              },
              tenders: [{
                paymentId: "synthetic-completed-payment"
              }]
            }
          }
        }
      },
      payments: {
        get: async (request, options) => {
          sdkPaymentReads++
          assert.deepEqual(request, {
            paymentId: "synthetic-completed-payment"
          })
          assert.equal(options.maxRetries, 0)

          return {
            payment: {
              id: "synthetic-completed-payment",
              orderId: "synthetic-square-order",
              locationId: "synthetic-test-location",
              status: "COMPLETED",
              amountMoney: {
                amount: 100n,
                currency: "USD"
              }
            }
          }
        }
      }
    }

    const adapter = createV3TrustedReconciliationAdapter({
      testClient: syntheticSquareClient,
      testDependencies: {
        connection: mongoose.connection,
        Order,
        Reservation,
        PaymentOperation,
        expectedLocationId: "synthetic-test-location"
      }
    })

    const recorded = await adapter.reconcile({
      orderId: id
    })

    assert.equal(recorded.recorded, true)
    assert.equal(recorded.retryAuthorized, false)
    assert.equal(recorded.squareCreationAuthorized, false)

    const paidState = await readState()

    assert.equal(paidState.order.status, "paid")
    assert.equal(paidState.order.paymentStatus, "paid")
    assert.equal(
      paidState.order.squarePaymentId,
      "synthetic-completed-payment"
    )
    assert.equal(
      paidState.order.squareOrderId,
      "synthetic-square-order"
    )
    assert.equal(
      paidState.operation.status,
      "completed"
    )
    assert.equal(
      paidState.reservation.status,
      "claim_pending"
    )

    console.log("PASS: Test-only adapter recorded payment")

    const replay = await adapter.reconcile({
      orderId: id
    })

    assert.equal(replay.recorded, false)
    assert.equal(replay.replay, true)
    assert.equal(replay.retryAuthorized, false)

    const afterReplay = await readState()

    assert.deepEqual(afterReplay, paidState)
    assert.equal(sdkOrderReads, 2)
    assert.equal(sdkPaymentReads, 2)
    assert.deepEqual(externalAttempts, [])

    console.log("PASS: Test-only adapter recognized exact replay")
    console.log("PASS: Same V3 records verified then recorded")
    console.log("PASS: Square SDK made no real network requests")

    console.log("REAL WEBHOOK + TEST-ONLY ADAPTER: PASSED")
    console.log("DATABASE: ISOLATED REPLICA SET")
    console.log("SQUARE: NO LIVE REQUESTS")
  } finally {
    if (server) {
      await new Promise(resolve => server.close(resolve))
    }

    if (mongoose) {
      await mongoose.disconnect()
    }

    if (replica) {
      await replica.stop()
    }

    globalThis.fetch = originalFetch
    http.request = originalHttpRequest
    https.request = originalHttpsRequest
    http.get = originalHttpGet
    https.get = originalHttpsGet
  }
})
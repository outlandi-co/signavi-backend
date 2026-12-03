import assert from "node:assert/strict"

import {
  coordinateV3ProductionReconciliationIsolated
} from "../utils/coordinateV3ProductionReconciliationIsolated.js"

const originalMode = process.env.NODE_ENV
process.env.NODE_ENV = "test"

const id = "507f191e810c19729de86401"

let databaseReads = 0
let squareReads = 0

const Order = {
  findById: () => ({
    lean: async () => {
      databaseReads++
      return null
    }
  })
}

const PaymentOperation = {
  findOne: () => ({
    lean: async () => {
      databaseReads++
      return null
    }
  })
}

const readSquareEvidence = async () => {
  squareReads++
  throw new Error("UNEXPECTED_SQUARE_LOOKUP")
}

try {
  await assert.rejects(
    coordinateV3ProductionReconciliationIsolated({
      orderId: "invalid",
      Order,
      PaymentOperation,
      readSquareEvidence
    }),
    /TRUSTED_COORDINATOR_DEPENDENCIES_REQUIRED/
  )

  assert.equal(databaseReads, 0)
  assert.equal(squareReads, 0)

  console.log("PASS: Invalid identity rejected before database access")

  await assert.rejects(
    coordinateV3ProductionReconciliationIsolated({
      orderId: id,
      Order,
      PaymentOperation,
      readSquareEvidence
    }),
    /PRODUCTION_PURCHASE_RECORD_MISSING/
  )

  assert.equal(databaseReads, 2)
  assert.equal(squareReads, 0)

  console.log("PASS: Missing purchase records block Square lookup")


  // Positive verification: server-stored identity drives Square lookup.
  const identityUrl = new URL(
    "../utils/smartShippingV3ReferenceIdentity.js",
    import.meta.url
  )

  const identityModule = await import(identityUrl.href)
  let makeReference =
    identityModule.createV3SquareSafeCheckoutReference

  if (typeof makeReference !== "function") {
    const { readFileSync } = await import("node:fs")
    const match = readFileSync(identityUrl, "utf8").match(
      /import\s*\{[^}]*\bcreateV3SquareSafeCheckoutReference\b[^}]*\}\s*from\s*["']([^"']+)["']/s
    )

    assert.ok(match, "Reference creator import not found")
    const module = await import(new URL(match[1], identityUrl).href)
    makeReference = module.createV3SquareSafeCheckoutReference
  }

  assert.equal(typeof makeReference, "function")

  const squareOrderId = "synthetic-square-order"
  const squarePaymentId = "synthetic-square-payment"
  const locationId = "synthetic-location"
  const purchaseKey = "signavi-v3-production-purchase-" + id
  const reference = makeReference({ orderId: id })

  const storedOrder = {
    _id: id,
    status: "payment_required",
    paymentStatus: "unpaid",
    squareEnvironment: "production",
    squareExpectedAmountCents: 100,
    currency: "USD",
    squarePaymentId: "",
    squareOrderId: "",
    squarePaymentLinkId: "",
    paymentUrl: ""
  }

  const storedOperation = {
    environment: "production",
    orderId: id,
    idempotencyKey: purchaseKey,
    checkoutReferenceId: reference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "isolated-owner",
    squareOrderId,
    squarePaymentLinkId: "synthetic-link",
    paymentUrl: "https://square.link/u/isolated"
  }

  const payment = {
    id: squarePaymentId,
    status: "COMPLETED",
    order_id: squareOrderId,
    location_id: locationId,
    amount_money: { amount: 100, currency: "USD" }
  }

  const squareOrder = {
    id: squareOrderId,
    reference_id: reference,
    location_id: locationId,
    total_money: { amount: 100, currency: "USD" }
  }

  let verifiedLookups = 0
  const previousLocation = process.env.SQUARE_PRODUCTION_LOCATION_ID

  try {
    process.env.SQUARE_PRODUCTION_LOCATION_ID = locationId

    const request = {
      orderId: id,
      Order: {
        findById: queryId => ({
          lean: async () => {
            assert.equal(queryId, id)
            return storedOrder
          }
        })
      },
      PaymentOperation: {
        findOne: query => ({
          lean: async () => {
            assert.equal(query.orderId, id)
            assert.equal(query.environment, "production")
            return storedOperation
          }
        })
      },
      readSquareEvidence: async ({ squareOrderId: requestedId }) => {
        verifiedLookups++
        assert.equal(requestedId, squareOrderId)
        return { payment, squareOrder }
      }
    }

    const verified =
      await coordinateV3ProductionReconciliationIsolated(request)

    assert.equal(verified.verified, true)
    assert.equal(verified.recorded, false)
    assert.equal(verified.databaseWriteAuthorized, false)
    assert.equal(verified.paymentCreationAuthorized, false)
    assert.equal(verified.retryAuthorized, false)
    assert.equal(verified.squareOrderId, squareOrderId)
    assert.equal(verified.squarePaymentId, squarePaymentId)
    assert.equal(verifiedLookups, 1)
    assert.equal(storedOrder.paymentStatus, "unpaid")

    console.log("PASS: Valid Square evidence verified without recording")

    await assert.rejects(
      coordinateV3ProductionReconciliationIsolated({
        ...request,
        readSquareEvidence: async ({ squareOrderId: requestedId }) => {
          assert.equal(requestedId, squareOrderId)
          return {
            payment: {
              ...payment,
              amount_money: { amount: 999, currency: "USD" }
            },
            squareOrder
          }
        }
      }),
      /V3 production webhook payment binding rejected/
    )

    assert.equal(storedOrder.paymentStatus, "unpaid")
    console.log("PASS: Wrong payment amount rejected without recording")
  } finally {
    if (previousLocation === undefined) {
      delete process.env.SQUARE_PRODUCTION_LOCATION_ID
    } else {
      process.env.SQUARE_PRODUCTION_LOCATION_ID = previousLocation
    }
  }

  process.env.NODE_ENV = "production"

  await assert.rejects(
    coordinateV3ProductionReconciliationIsolated({
      orderId: id,
      Order,
      PaymentOperation,
      readSquareEvidence
    }),
    /ISOLATED_TEST_ONLY/
  )

  assert.equal(databaseReads, 2)
  assert.equal(squareReads, 0)

  console.log("PASS: Production execution blocked")
  console.log("PASS: No external Square requests")
  console.log("PASS: No database writes")
  console.log("PASS: No payment creation")
} finally {
  if (originalMode === undefined) {
    delete process.env.NODE_ENV
  } else {
    process.env.NODE_ENV = originalMode
  }
}

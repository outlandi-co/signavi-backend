
import {
  recoverV3ProductionUncertainRecordingIsolated
} from "../utils/recoverV3ProductionUncertainRecordingIsolated.js"

import {
  runV3ProductionReconciliationHandoffIsolated
} from "../utils/runV3ProductionReconciliationHandoffIsolated.js"

import {
  coordinateV3ProductionReconciliationIsolated
} from "../utils/coordinateV3ProductionReconciliationIsolated.js"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"

import Reservation from "../models/SmartShippingV3ProductionPurchaseReservation.js"
import PaymentOperation from "../models/SmartShippingV3PaymentOperation.js"
import { recordV3ProductionVerifiedEntryIsolated } from "../utils/recordV3ProductionVerifiedEntryIsolated.js"
import { readFileSync } from "node:fs"

const identityUrl = new URL(
  "../utils/smartShippingV3ReferenceIdentity.js",
  import.meta.url
)

const identityModule = await import(identityUrl.href)

let createV3SquareSafeCheckoutReference =
  identityModule.createV3SquareSafeCheckoutReference

if (typeof createV3SquareSafeCheckoutReference !== "function") {
  const source = readFileSync(identityUrl, "utf8")

  const match = source.match(
    /import\s*\{[^}]*\bcreateV3SquareSafeCheckoutReference\b[^}]*\}\s*from\s*["']([^"']+)["']/s
  )

  assert.ok(match, "Square-safe reference creator import not found")

  const sourceModule = await import(
    new URL(match[1], identityUrl).href
  )

  createV3SquareSafeCheckoutReference =
    sourceModule.createV3SquareSafeCheckoutReference
}

assert.equal(
  typeof createV3SquareSafeCheckoutReference,
  "function"
)

process.env.NODE_ENV = "test"

const id = "507f191e810c19729de86401"
const purchaseKey = `signavi-v3-production-purchase-${id}`
const reference = createV3SquareSafeCheckoutReference({ orderId: id })
const locationId = "isolated-location"
const squareId = "isolated-square-order"
const paymentId = "isolated-square-payment"

const Order = mongoose.model(
  "IsolatedV3VerifiedTransactionOrder",
  new mongoose.Schema({
    status: String,
    paymentStatus: String,
    squareEnvironment: String,
    squareExpectedAmountCents: Number,
    currency: String,
    squarePaymentId: String,
    squareOrderId: String,
    squarePaymentLinkId: String,
    paymentUrl: String,
    paymentMethod: String,
    paidAt: Date
  }, { collection: "isolated_v3_verified_transaction_orders" })
)

const payment = {
  id: paymentId,
  status: "COMPLETED",
  order_id: squareId,
  location_id: locationId,
  amount_money: { amount: 100, currency: "USD" }
}

const squareOrder = {
  id: squareId,
  reference_id: reference,
  location_id: locationId,
  total_money: { amount: 100, currency: "USD" }
}

let mongo

try {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" }
  })

  const uri = mongo.getUri()

  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/)

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000
  })

  await Promise.all([
    Order.init(),
    Reservation.init(),
    PaymentOperation.init()
  ])

  await Order.create({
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
  })

  await Reservation.create({
    environment: "production",
    orderId: id,
    purchaseKey,
    idempotencyKey: purchaseKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: id,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: id,
    idempotencyKey: purchaseKey,
    checkoutReferenceId: reference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "isolated-owner",
    squareOrderId: squareId,
    squarePaymentLinkId: "isolated-link",
    paymentUrl: "https://square.link/u/isolated"
  })

  let evidenceLookups = 0

  async function verifyAndRecord(
    paymentInput = payment,
    orderInput = squareOrder
  ) {
    return recordV3ProductionVerifiedEntryIsolated({
      orderId: id,
      connection: mongoose.connection,
      Order,
      Reservation,
      PaymentOperation,
      expectedLocationId: locationId,

      // Synthetic trusted-adapter substitute, TEST ONLY.
      // Production must own the authenticated Square lookup.
      lookupSquareEvidence: async ({ squareOrderId }) => {
        evidenceLookups++

        assert.equal(squareOrderId, squareId)

        return {
          payment: paymentInput,
          squareOrder: orderInput
        }
      }
    })
  }


  // Test-only handoff: verify through the coordinator first.
  // The existing verified-entry recorder independently verifies
  // Square evidence again before opening its MongoDB transaction.
  const previousLocation = process.env.SQUARE_PRODUCTION_LOCATION_ID

  try {
    process.env.SQUARE_PRODUCTION_LOCATION_ID = locationId

    const verification =
      await coordinateV3ProductionReconciliationIsolated({
        orderId: id,
        Order,
        PaymentOperation,
        readSquareEvidence: async ({ squareOrderId }) => {
          assert.equal(squareOrderId, squareId)

          return {
            payment,
            squareOrder
          }
        }
      })

    assert.equal(verification.verified, true)
    assert.equal(verification.recorded, false)
    assert.equal(verification.databaseWriteAuthorized, false)
    assert.equal(verification.squarePaymentId, paymentId)

    const beforeRecording = await Order.findById(id).lean()
    assert.equal(beforeRecording.paymentStatus, "unpaid")

    console.log(
      "PASS: Coordinator verification precedes isolated recording"
    )
  } finally {
    if (previousLocation === undefined) {
      delete process.env.SQUARE_PRODUCTION_LOCATION_ID
    } else {
      process.env.SQUARE_PRODUCTION_LOCATION_ID = previousLocation
    }
  }



  // Simulate a failure after coordinator verification, but
  // before the recorder can verify evidence or write to MongoDB.
  // Recovery must read durable state without another attempt.
  const uncertainPreviousLocation =
    process.env.SQUARE_PRODUCTION_LOCATION_ID

  let uncertainLookups = 0

  try {
    process.env.SQUARE_PRODUCTION_LOCATION_ID = locationId

    const uncertain =
      await runV3ProductionReconciliationHandoffIsolated({
        orderId: id,
        connection: mongoose.connection,
        Order,
        Reservation,
        PaymentOperation,
        expectedLocationId: locationId,

        readSquareEvidence: async ({ squareOrderId }) => {
          evidenceLookups++
          uncertainLookups++

          assert.equal(squareOrderId, squareId)

          if (uncertainLookups === 1) {
            return { payment, squareOrder }
          }

          throw new Error("SIMULATED_EVIDENCE_LOOKUP_FAILURE")
        }
      })

    assert.equal(uncertainLookups, 2)
    assert.equal(uncertain.recording, null)
    assert.equal(uncertain.recovery.outcome, "unknown")
    assert.equal(
      uncertain.recovery.reason,
      "PAYMENT_NOT_RECORDED"
    )
    assert.equal(uncertain.recovery.retryAuthorized, false)
    assert.equal(
      uncertain.recovery.paymentCreationAuthorized,
      false
    )
    assert.equal(uncertain.retryAuthorized, false)
    assert.equal(uncertain.squareCreationAuthorized, false)

    const afterUncertain = await Order.findById(id).lean()
    assert.equal(afterUncertain.status, "payment_required")
    assert.equal(afterUncertain.paymentStatus, "unpaid")

    const operationAfterUncertain =
      await PaymentOperation.findOne({
        orderId: id,
        environment: "production"
      }).lean()

    assert.equal(
      operationAfterUncertain.status,
      "reconciliation_required"
    )

    console.log(
      "PASS: Uncertain recording remains unpaid without retry"
    )
  } finally {
    if (uncertainPreviousLocation === undefined) {
      delete process.env.SQUARE_PRODUCTION_LOCATION_ID
    } else {
      process.env.SQUARE_PRODUCTION_LOCATION_ID =
        uncertainPreviousLocation
    }
  }

  // Full test-only handoff:
  // coordinator -> independent verification -> MongoDB recording.
  const previousHandoffLocation =
    process.env.SQUARE_PRODUCTION_LOCATION_ID

  let handoff

  try {
    process.env.SQUARE_PRODUCTION_LOCATION_ID = locationId

    handoff = await runV3ProductionReconciliationHandoffIsolated({
      orderId: id,
      connection: mongoose.connection,
      Order,
      Reservation,
      PaymentOperation,
      expectedLocationId: locationId,

      // Synthetic evidence: no external Square requests.
      readSquareEvidence: async ({ squareOrderId }) => {
        evidenceLookups++

        assert.equal(squareOrderId, squareId)

        return {
          payment,
          squareOrder
        }
      }
    })
  } finally {
    if (previousHandoffLocation === undefined) {
      delete process.env.SQUARE_PRODUCTION_LOCATION_ID
    } else {
      process.env.SQUARE_PRODUCTION_LOCATION_ID =
        previousHandoffLocation
    }
  }

  assert.equal(handoff.verification.verified, true)
  assert.equal(handoff.recovery.outcome, "recorded")
  assert.equal(
    handoff.recovery.reason,
    "RECORDING_ACKNOWLEDGED"
  )
  assert.equal(handoff.recovery.retryAuthorized, false)
  assert.equal(handoff.recovery.paymentCreationAuthorized, false)

  console.log("PASS: Recovery acknowledges verified recording")

  assert.equal(handoff.verification.recorded, false)
  assert.equal(handoff.squareCreationAuthorized, false)
  assert.equal(handoff.retryAuthorized, false)

  const success = handoff.recording

  console.log(
    "PASS: Single handoff verifies and records payment transactionally"
  )


  assert.equal(success.recorded, true)
  assert.equal(success.squareCreationAuthorized, false)

  const saved = await Order.findById(id).lean()

  assert.equal(saved.status, "paid")
  assert.equal(saved.paymentStatus, "paid")
  assert.equal(saved.squarePaymentId, paymentId)
  assert.equal(saved.squareOrderId, squareId)

  // Simulate an acknowledgment lost AFTER a successful commit.
  // The order is already paid in the isolated database.
  // Recovery must read durable state, not record again.
  let recoveryAttempts = 0

  const recovered =
    await recoverV3ProductionUncertainRecordingIsolated({
      orderId: id,
      Order,
      squarePaymentId: paymentId,
      squareOrderId: squareId,
      amountCents: 100,

      attemptRecording: async () => {
        recoveryAttempts++
        throw new Error("SIMULATED_LOST_COMMIT_ACKNOWLEDGMENT")
      }
    })

  assert.equal(recoveryAttempts, 1)
  assert.equal(
    recovered.outcome,
    "matching_payment_recorded"
  )
  assert.equal(
    recovered.reason,
    "EXACT_DURABLE_PAYMENT_MATCH"
  )
  assert.equal(recovered.retryAuthorized, false)
  assert.equal(recovered.paymentCreationAuthorized, false)
  assert.equal(recovered.databaseWriteAuthorized, false)

  const paidAfterRecovery = await Order.findById(id).lean()

  assert.equal(paidAfterRecovery.status, "paid")
  assert.equal(paidAfterRecovery.paymentStatus, "paid")
  assert.equal(paidAfterRecovery.squarePaymentId, paymentId)
  assert.equal(paidAfterRecovery.squareOrderId, squareId)

  console.log(
    "PASS: Lost acknowledgment recovered from durable payment"
  )


  console.log("PASS: Real verifier accepts synthetic Square lookup fixtures")
  console.log("PASS: Transaction durably records verified payment")

  const replay = await verifyAndRecord()

  assert.equal(replay.replay, true)
  assert.equal(replay.recorded, false)

  console.log("PASS: Exact paid replay creates no second write")

  await assert.rejects(
    verifyAndRecord({
      ...payment,
      id: "conflicting-payment"
    }),
    /rejected/
  )

  console.log("PASS: Conflicting payment rejected")

  await assert.rejects(
    verifyAndRecord({
      ...payment,
      amount_money: { amount: 999, currency: "USD" }
    }),
    /rejected/
  )

  console.log("PASS: Wrong amount rejected")

  await assert.rejects(
    verifyAndRecord(payment, {
      ...squareOrder,
      location_id: "wrong-location"
    }),
    /rejected/
  )

  console.log("PASS: Wrong Square location rejected")

  assert.equal(
    await Order.countDocuments({
      _id: id,
      paymentStatus: "paid",
      squarePaymentId: paymentId
    }),
    1
  )

  console.log("PASS: Exactly one matching paid order persists")

  assert.equal(evidenceLookups, 8)

  console.log("PASS: All recording attempts used the evidence lookup")

  console.log("")
  console.log("STEP 67 VERIFIED ENTRY MONGODB INTEGRATION: PASSED")
  console.log("DATABASE: ISOLATED MONGODB REPLICA SET")
  console.log("SQUARE: SYNTHETIC FIXTURES, NO EXTERNAL CALLS")
  console.log("NO PRODUCTION WEBHOOK CHANGES")
  console.log("NO LIVE PAYMENT CREATION")

} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}

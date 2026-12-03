import {
  recoverV3TrustedRecordingAcknowledgement
} from "../utils/recoverV3TrustedRecordingAcknowledgement.js"
import {
  inspectV3TrustedReconciliationOutcome
} from "../utils/inspectV3TrustedReconciliationOutcome.js"
import {
  createV3TrustedReconciliationAdapter
} from "../utils/createV3TrustedReconciliationAdapter.js"
﻿import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"

import {
  createV3SquareSafeCheckoutReference
} from "../utils/smartShippingV3CheckoutReference.js"

import {
  reconcileV3ProductionPaymentTrusted
} from "../utils/reconcileV3ProductionPaymentTrusted.js"

process.env.NODE_ENV = "test"

const id = "507f191e810c19729de86409"
const purchaseKey = `signavi-v3-production-purchase-${id}`
const reference = createV3SquareSafeCheckoutReference({ orderId: id })
const locationId = "isolated-location"
const squareId = "isolated-square-order-trusted"
const paymentId = "isolated-square-payment-trusted"

const Order = mongoose.model(
  "TrustedV3Order",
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
  })
)

const Reservation = mongoose.model(
  "TrustedV3Reservation",
  new mongoose.Schema({
    environment: String,
    orderId: mongoose.Schema.Types.ObjectId,
    purchaseKey: String,
    idempotencyKey: String,
    claimedByDocumentType: String,
    claimedByDocumentId: mongoose.Schema.Types.ObjectId,
    status: String,
    attemptClaimedAt: Date,
    updatedAt: Date
  })
)

const PaymentOperation = mongoose.model(
  "TrustedV3PaymentOperation",
  new mongoose.Schema({
    environment: String,
    orderId: mongoose.Schema.Types.ObjectId,
    idempotencyKey: String,
    checkoutReferenceId: String,
    amountCents: Number,
    status: String,
    squareCreationAttemptClaimedAt: Date,
    requestOwner: String,
    squareOrderId: String,
    squarePaymentLinkId: String,
    paymentUrl: String,
    updatedAt: Date
  })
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
    requestOwner: "trusted-test-owner",
    squareOrderId: squareId,
    squarePaymentLinkId: "trusted-link",
    paymentUrl: "https://square.link/u/trusted"
  })

  process.env.SQUARE_PRODUCTION_LOCATION_ID = locationId

  let evidenceLookups = 0

  const testDependencies = {
    connection: mongoose.connection,
    Order,
    Reservation,
    PaymentOperation,
    expectedLocationId: locationId,
    readSquareEvidence: async ({ squareOrderId }) => {
      evidenceLookups++
      assert.equal(squareOrderId, squareId)
      return { payment, squareOrder }
    }
  }


  // No invalid Square payment may alter the stored purchase.
  const badEvidenceCases = [
    {
      label: "wrong amount",
      payment: {
        ...payment,
        amount_money: { amount: 999, currency: "USD" }
      },
      squareOrder
    },
    {
      label: "wrong location",
      payment: { ...payment, location_id: "wrong-location" },
      squareOrder
    },
    {
      label: "wrong checkout reference",
      payment,
      squareOrder: {
        ...squareOrder,
        reference_id: "wrong-reference"
      }
    }
  ]

  for (const bad of badEvidenceCases) {
    await assert.rejects(
      reconcileV3ProductionPaymentTrusted({
        orderId: id,
        testDependencies: {
          ...testDependencies,
          readSquareEvidence: async ({ squareOrderId }) => {
            assert.equal(squareOrderId, squareId)
            return {
              payment: bad.payment,
              squareOrder: bad.squareOrder
            }
          }
        }
      }),
      /V3 production webhook payment binding rejected/
    )

    const unchangedOrder = await Order.findById(id).lean()
    const unchangedOperation = await PaymentOperation.findOne({
      orderId: id,
      environment: "production"
    }).lean()

    assert.equal(
      unchangedOrder.paymentStatus,
      "unpaid",
      bad.label
    )
    assert.equal(
      unchangedOperation.status,
      "reconciliation_required",
      bad.label
    )
  }

  console.log("PASS: Invalid Square evidence rejected without writes")


  const recoveryInput = {
    orderId: id,
    squarePaymentId: paymentId,
    squareOrderId: squareId,
    amountCents: 100,
    Order,
    Reservation,
    PaymentOperation
  }

  const unpaidRecovery =
    await inspectV3TrustedReconciliationOutcome(recoveryInput)

  assert.equal(unpaidRecovery.outcome, "unknown")
  assert.equal(unpaidRecovery.reason, "PAYMENT_NOT_RECORDED")
  assert.equal(unpaidRecovery.retryAuthorized, false)

  console.log("PASS: Three-record recovery holds unpaid payment")

  const first = await reconcileV3ProductionPaymentTrusted({
    orderId: id,
    testDependencies
  })

  assert.equal(first.recorded, true)
  assert.equal(first.retryAuthorized, false)
  assert.equal(first.squareCreationAuthorized, false)

  const savedOrder = await Order.findById(id).lean()
  const savedOperation = await PaymentOperation.findOne({
    orderId: id,
    environment: "production"
  }).lean()

  assert.equal(savedOrder.status, "paid")
  assert.equal(savedOrder.paymentStatus, "paid")
  assert.equal(savedOrder.squarePaymentId, paymentId)
  assert.equal(savedOrder.squareOrderId, squareId)
  assert.equal(savedOperation.status, "completed")

  console.log("PASS: Trusted reconciliation records verified payment")


  const paidRecovery =
    await inspectV3TrustedReconciliationOutcome(recoveryInput)

  assert.equal(
    paidRecovery.outcome,
    "matching_payment_recorded"
  )
  assert.equal(
    paidRecovery.reason,
    "EXACT_DURABLE_THREE_RECORD_MATCH"
  )
  assert.equal(paidRecovery.retryAuthorized, false)
  assert.equal(paidRecovery.paymentCreationAuthorized, false)
  assert.equal(paidRecovery.databaseWriteAuthorized, false)

  console.log("PASS: Three-record recovery identifies durable payment")

  await PaymentOperation.updateOne({
    environment: "production",
    orderId: id
  }, {
    $set: { status: "reconciliation_required" }
  })

  const inconsistentRecovery =
    await inspectV3TrustedReconciliationOutcome(recoveryInput)

  assert.equal(inconsistentRecovery.outcome, "hold")
  assert.equal(
    inconsistentRecovery.reason,
    "CONFLICTING_PAID_STATE"
  )
  assert.equal(inconsistentRecovery.retryAuthorized, false)

  await PaymentOperation.updateOne({
    environment: "production",
    orderId: id
  }, {
    $set: { status: "completed" }
  })

  console.log("PASS: Three-record recovery holds inconsistent state")

  const replay = await reconcileV3ProductionPaymentTrusted({
    orderId: id,
    testDependencies
  })

  assert.equal(replay.recorded, false)
  assert.equal(replay.replay, true)
  assert.equal(evidenceLookups, 2)

  console.log("PASS: Trusted reconciliation rejects duplicate recording")

  // The original payment is now durable. Concurrent deliveries
  // must all recognize that payment, not record a new one.
  const parallel = await Promise.all(
    Array.from({ length: 12 }, () =>
      reconcileV3ProductionPaymentTrusted({
        orderId: id,
        testDependencies
      })
    )
  )

  assert.equal(parallel.length, 12)
  assert.ok(parallel.every(item =>
    item.recorded === false &&
    item.replay === true &&
    item.retryAuthorized === false
  ))

  const afterParallel = await Order.findById(id).lean()
  const operationAfterParallel = await PaymentOperation.findOne({
    orderId: id,
    environment: "production"
  }).lean()

  assert.equal(afterParallel.status, "paid")
  assert.equal(afterParallel.squarePaymentId, paymentId)
  assert.equal(operationAfterParallel.status, "completed")
  assert.equal(evidenceLookups, 14)

  console.log("PASS: Concurrent paid replays create no additional writes")




  // Second synthetic order: all callers start while unpaid.
  // MongoDB must allow only one durable payment recording.
  const raceId = "507f191e810c19729de8640a"
  const racePurchaseKey =
    "signavi-v3-production-purchase-" + raceId
  const raceReference =
    createV3SquareSafeCheckoutReference({ orderId: raceId })
  const raceSquareId = "isolated-square-order-race"
  const racePaymentId = "isolated-square-payment-race"

  await Order.create({
    _id: raceId,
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
    orderId: raceId,
    purchaseKey: racePurchaseKey,
    idempotencyKey: racePurchaseKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: raceId,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: raceId,
    idempotencyKey: racePurchaseKey,
    checkoutReferenceId: raceReference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "trusted-race-owner",
    squareOrderId: raceSquareId,
    squarePaymentLinkId: "trusted-race-link",
    paymentUrl: "https://square.link/u/trusted-race"
  })

  const racePayment = {
    ...payment,
    id: racePaymentId,
    order_id: raceSquareId
  }

  const raceSquareOrder = {
    ...squareOrder,
    id: raceSquareId,
    reference_id: raceReference
  }

  let raceLookups = 0

  const raceDependencies = {
    ...testDependencies,
    readSquareEvidence: async ({ squareOrderId }) => {
      raceLookups++
      assert.equal(squareOrderId, raceSquareId)
      return {
        payment: racePayment,
        squareOrder: raceSquareOrder
      }
    }
  }

  const raceResults = await Promise.allSettled(
    Array.from({ length: 12 }, () =>
      reconcileV3ProductionPaymentTrusted({
        orderId: raceId,
        testDependencies: raceDependencies
      })
    )
  )

  const recordedResults = raceResults.filter(
    item =>
      item.status === "fulfilled" &&
      item.value.recorded === true
  )

  assert.equal(
    recordedResults.length,
    1,
    "Exactly one recording call must succeed"
  )

  for (const item of raceResults) {
    if (item.status === "fulfilled") {
      assert.equal(item.value.squareCreationAuthorized, false)
      assert.equal(item.value.retryAuthorized, false)

      assert.ok(
        item.value.recorded === true ||
        item.value.replay === true
      )
    }
  }

  const raceSavedOrder = await Order.findById(raceId).lean()

  const raceSavedOperation = await PaymentOperation.findOne({
    environment: "production",
    orderId: raceId
  }).lean()

  const raceSavedReservation = await Reservation.findOne({
    environment: "production",
    orderId: raceId
  }).lean()

  assert.equal(raceResults.length, 12)
  assert.equal(raceLookups, 12)

  assert.equal(raceSavedOrder.status, "paid")
  assert.equal(raceSavedOrder.paymentStatus, "paid")
  assert.equal(raceSavedOrder.squarePaymentId, racePaymentId)
  assert.equal(raceSavedOrder.squareOrderId, raceSquareId)

  assert.equal(raceSavedOperation.status, "completed")
  assert.equal(raceSavedReservation.status, "claim_pending")

  console.log(
    "PASS: Initial-write race records exactly one payment"
  )
  console.log(
    "Initial-write race:",
    recordedResults.length,
    "recorded;",
    raceResults.filter(item =>
      item.status === "fulfilled" &&
      item.value.replay === true
    ).length,
    "replayed;",
    raceResults.filter(item =>
      item.status === "rejected"
    ).length,
    "rejected"
  )


  // Third isolated order: test the complete Square SDK adapter path.
  const sdkId = "507f191e810c19729de8640b"
  const sdkPurchaseKey =
    "signavi-v3-production-purchase-" + sdkId
  const sdkReference =
    createV3SquareSafeCheckoutReference({ orderId: sdkId })
  const sdkOrderId = "isolated-square-order-sdk"
  const sdkPaymentId = "isolated-square-payment-sdk"

  await Order.create({
    _id: sdkId,
    status: "payment_required",
    paymentStatus: "unpaid",
    squareEnvironment: "production",
    squareExpectedAmountCents: 100,
    currency: "USD",
    squarePaymentId: "",
    squareOrderId: ""
  })

  await Reservation.create({
    environment: "production",
    orderId: sdkId,
    purchaseKey: sdkPurchaseKey,
    idempotencyKey: sdkPurchaseKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: sdkId,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: sdkId,
    idempotencyKey: sdkPurchaseKey,
    checkoutReferenceId: sdkReference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "trusted-sdk-owner",
    squareOrderId: sdkOrderId,
    squarePaymentLinkId: "trusted-sdk-link",
    paymentUrl: "https://square.link/u/trusted-sdk"
  })

  let sdkOrderReads = 0
  let sdkPaymentReads = 0
  let injectAliasConflict = true

  const mockSquareClient = {
    orders: {
      get: async (request, options) => {
        sdkOrderReads++
        assert.deepEqual(request, { orderId: sdkOrderId })
        assert.equal(options.maxRetries, 0)

        return {
          order: {
            id: sdkOrderId,
            locationId,
            referenceId: sdkReference,
            totalMoney: { amount: 100n, currency: "USD" },
            tenders: [{ paymentId: sdkPaymentId }]
          }
        }
      }
    },
    payments: {
      get: async (request, options) => {
        sdkPaymentReads++
        assert.deepEqual(request, { paymentId: sdkPaymentId })
        assert.equal(options.maxRetries, 0)

        return {
          payment: {
            id: sdkPaymentId,
            orderId: sdkOrderId,
            locationId,
            status: "COMPLETED",
            amountMoney: { amount: 100n, currency: "USD" },
            ...(injectAliasConflict
              ? { location_id: "conflicting-location" }
              : {})
          }
        }
      }
    }
  }

  const sdkAdapter = createV3TrustedReconciliationAdapter({
    testClient: mockSquareClient,
    testDependencies: {
      connection: mongoose.connection,
      Order,
      Reservation,
      PaymentOperation,
      expectedLocationId: locationId
    }
  })

  await assert.rejects(
    sdkAdapter.reconcile({ orderId: sdkId }),
    /SQUARE_EVIDENCE_ALIAS_CONFLICT/
  )

  const beforeSdkRecording = await Order.findById(sdkId).lean()
  assert.equal(beforeSdkRecording.paymentStatus, "unpaid")

  console.log("PASS: Conflicting SDK aliases rejected")

  injectAliasConflict = false

  const sdkRecorded = await sdkAdapter.reconcile({
    orderId: sdkId
  })

  assert.equal(sdkRecorded.recorded, true)
  assert.equal(sdkRecorded.squareCreationAuthorized, false)
  assert.equal(sdkRecorded.retryAuthorized, false)

  const sdkSavedOrder = await Order.findById(sdkId).lean()
  const sdkSavedOperation = await PaymentOperation.findOne({
    environment: "production",
    orderId: sdkId
  }).lean()

  assert.equal(sdkSavedOrder.status, "paid")
  assert.equal(sdkSavedOrder.paymentStatus, "paid")
  assert.equal(sdkSavedOrder.squarePaymentId, sdkPaymentId)
  assert.equal(sdkSavedOrder.squareOrderId, sdkOrderId)
  assert.equal(sdkSavedOperation.status, "completed")

  console.log("PASS: Square SDK adapter records verified payment")

  const sdkReplay = await sdkAdapter.reconcile({
    orderId: sdkId
  })

  assert.equal(sdkReplay.recorded, false)
  assert.equal(sdkReplay.replay, true)
  assert.equal(sdkReplay.retryAuthorized, false)
  assert.equal(sdkOrderReads, 3)
  assert.equal(sdkPaymentReads, 3)

  console.log("PASS: Square SDK adapter recognizes paid replay")


  // Fourth isolated order: commit succeeds but its acknowledgment is lost.
  const lostId = "507f191e810c19729de8640c"
  const lostKey = "signavi-v3-production-purchase-" + lostId
  const lostReference =
    createV3SquareSafeCheckoutReference({ orderId: lostId })
  const lostSquareOrderId = "isolated-square-order-lost-ack"
  const lostPaymentId = "isolated-square-payment-lost-ack"

  await Order.create({
    _id: lostId,
    status: "payment_required",
    paymentStatus: "unpaid",
    squareEnvironment: "production",
    squareExpectedAmountCents: 100,
    currency: "USD",
    squarePaymentId: "",
    squareOrderId: ""
  })

  await Reservation.create({
    environment: "production",
    orderId: lostId,
    purchaseKey: lostKey,
    idempotencyKey: lostKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: lostId,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: lostId,
    idempotencyKey: lostKey,
    checkoutReferenceId: lostReference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "lost-ack-test-owner",
    squareOrderId: lostSquareOrderId,
    squarePaymentLinkId: "lost-ack-link",
    paymentUrl: "https://square.link/u/lost-ack"
  })

  let recordingAttempts = 0
  let lostEvidenceLookups = 0

  const lostDependencies = {
    ...testDependencies,
    readSquareEvidence: async ({ squareOrderId }) => {
      lostEvidenceLookups++
      assert.equal(squareOrderId, lostSquareOrderId)

      return {
        payment: {
          ...payment,
          id: lostPaymentId,
          order_id: lostSquareOrderId
        },
        squareOrder: {
          ...squareOrder,
          id: lostSquareOrderId,
          reference_id: lostReference
        }
      }
    }
  }

  const recovered = await recoverV3TrustedRecordingAcknowledgement({
    recoveryInput: {
      orderId: lostId,
      squarePaymentId: lostPaymentId,
      squareOrderId: lostSquareOrderId,
      amountCents: 100,
      Order,
      Reservation,
      PaymentOperation
    },
    attemptRecording: async () => {
      recordingAttempts++

      const committed = await reconcileV3ProductionPaymentTrusted({
        orderId: lostId,
        testDependencies: lostDependencies
      })

      assert.equal(committed.recorded, true)

      // The transaction committed, but the caller never
      // received a successful acknowledgment.
      throw new Error("SIMULATED_ACKNOWLEDGMENT_LOST")
    }
  })

  assert.equal(
    recovered.outcome,
    "matching_payment_recorded"
  )
  assert.equal(
    recovered.reason,
    "EXACT_DURABLE_THREE_RECORD_MATCH"
  )
  assert.equal(recovered.retryAuthorized, false)
  assert.equal(recovered.paymentCreationAuthorized, false)
  assert.equal(recovered.databaseWriteAuthorized, false)

  assert.equal(recordingAttempts, 1)
  assert.equal(lostEvidenceLookups, 1)

  const durableOrder = await Order.findById(lostId).lean()
  const durableOperation = await PaymentOperation.findOne({
    environment: "production",
    orderId: lostId
  }).lean()

  assert.equal(durableOrder.status, "paid")
  assert.equal(durableOrder.squarePaymentId, lostPaymentId)
  assert.equal(durableOperation.status, "completed")

  console.log(
    "PASS: Lost acknowledgment recovered from durable state"
  )
  console.log(
    "PASS: Recovery made exactly one recording attempt"
  )


  // Simulate a driver-reported ambiguous commit after MongoDB
  // has durably committed all three transaction updates.
  const ambiguousId = "507f191e810c19729de8640d"
  const ambiguousKey =
    "signavi-v3-production-purchase-" + ambiguousId
  const ambiguousReference =
    createV3SquareSafeCheckoutReference({
      orderId: ambiguousId
    })

  const ambiguousSquareOrderId =
    "isolated-square-order-ambiguous"
  const ambiguousPaymentId =
    "isolated-square-payment-ambiguous"

  await Order.create({
    _id: ambiguousId,
    status: "payment_required",
    paymentStatus: "unpaid",
    squareEnvironment: "production",
    squareExpectedAmountCents: 100,
    currency: "USD",
    squarePaymentId: "",
    squareOrderId: ""
  })

  await Reservation.create({
    environment: "production",
    orderId: ambiguousId,
    purchaseKey: ambiguousKey,
    idempotencyKey: ambiguousKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: ambiguousId,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: ambiguousId,
    idempotencyKey: ambiguousKey,
    checkoutReferenceId: ambiguousReference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "ambiguous-test-owner",
    squareOrderId: ambiguousSquareOrderId,
    squarePaymentLinkId: "ambiguous-link",
    paymentUrl: "https://square.link/u/ambiguous"
  })

  let sessionsStarted = 0
  let commitCalls = 0
  let evidenceReads = 0


  const ambiguousConnection = {
    async startSession() {
      sessionsStarted++

      // Return a REAL MongoDB ClientSession.
      const session = await mongoose.connection.startSession()


      const originalCommitTransaction =
        session.commitTransaction.bind(session)

      session.commitTransaction = async (...args) => {
        commitCalls++

        await originalCommitTransaction(...args)

        const error = new Error("SIMULATED_UNKNOWN_COMMIT")
        error.hasErrorLabel = label =>
          label === "UnknownTransactionCommitResult"

        throw error
      }

      return session
    }
  }

  const ambiguousResult =
    await reconcileV3ProductionPaymentTrusted({
      orderId: ambiguousId,
      testDependencies: {
        ...testDependencies,
        connection: ambiguousConnection,
        readSquareEvidence: async ({ squareOrderId }) => {
          evidenceReads++
          assert.equal(
            squareOrderId,
            ambiguousSquareOrderId
          )

          return {
            payment: {
              ...payment,
              id: ambiguousPaymentId,
              order_id: ambiguousSquareOrderId
            },
            squareOrder: {
              ...squareOrder,
              id: ambiguousSquareOrderId,
              reference_id: ambiguousReference
            }
          }
        }
      }
    })

  assert.equal(
    ambiguousResult.outcome,
    "matching_payment_recorded"
  )
  assert.equal(
    ambiguousResult.reason,
    "EXACT_DURABLE_THREE_RECORD_MATCH"
  )
  assert.equal(ambiguousResult.recorded, false)
  assert.equal(ambiguousResult.retryAuthorized, false)
  assert.equal(
    ambiguousResult.squareCreationAuthorized,
    false
  )

  assert.equal(sessionsStarted, 1)
  assert.equal(commitCalls, 1)
  assert.equal(evidenceReads, 1)

  const ambiguousSavedOrder =
    await Order.findById(ambiguousId).lean()

  const ambiguousSavedOperation =
    await PaymentOperation.findOne({
      environment: "production",
      orderId: ambiguousId
    }).lean()

  assert.equal(ambiguousSavedOrder.status, "paid")
  assert.equal(
    ambiguousSavedOrder.squarePaymentId,
    ambiguousPaymentId
  )
  assert.equal(
    ambiguousSavedOperation.status,
    "completed"
  )

  console.log(
    "PASS: Labeled commit ambiguity recovered durable payment"
  )
  console.log(
    "PASS: Ambiguous commit used one recording transaction"
  )


  // Pre-commit failure: Reservation and PaymentOperation updates
  // execute inside the transaction, then the Order update fails.
  // None of the three changes may become durable.
  const rollbackId = "507f191e810c19729de8640f"
  const rollbackKey =
    "signavi-v3-production-purchase-" + rollbackId
  const rollbackReference =
    createV3SquareSafeCheckoutReference({ orderId: rollbackId })
  const rollbackSquareOrderId = "isolated-square-order-rollback"
  const rollbackPaymentId = "isolated-square-payment-rollback"

  await Order.create({
    _id: rollbackId,
    status: "payment_required",
    paymentStatus: "unpaid",
    squareEnvironment: "production",
    squareExpectedAmountCents: 100,
    currency: "USD",
    squarePaymentId: "",
    squareOrderId: ""
  })

  await Reservation.create({
    environment: "production",
    orderId: rollbackId,
    purchaseKey: rollbackKey,
    idempotencyKey: rollbackKey,
    claimedByDocumentType: "order",
    claimedByDocumentId: rollbackId,
    status: "claim_pending",
    attemptClaimedAt: new Date()
  })

  await PaymentOperation.create({
    environment: "production",
    orderId: rollbackId,
    idempotencyKey: rollbackKey,
    checkoutReferenceId: rollbackReference,
    amountCents: 100,
    status: "reconciliation_required",
    squareCreationAttemptClaimedAt: new Date(),
    requestOwner: "rollback-test-owner",
    squareOrderId: rollbackSquareOrderId,
    squarePaymentLinkId: "rollback-test-link",
    paymentUrl: "https://square.link/u/rollback-test"
  })

  const readRollbackState = async () => ({
    order: await Order.findById(rollbackId).lean(),
    reservation: await Reservation.findOne({
      environment: "production",
      orderId: rollbackId,
      purchaseKey: rollbackKey
    }).lean(),
    operation: await PaymentOperation.findOne({
      environment: "production",
      orderId: rollbackId,
      idempotencyKey: rollbackKey
    }).lean()
  })

  const rollbackBefore = await readRollbackState()

  assert.ok(rollbackBefore.order)
  assert.ok(rollbackBefore.reservation)
  assert.ok(rollbackBefore.operation)

  let startedSessions = 0
  let abortCalls = 0
  let commitCallsBeforeFailure = 0
  let reservationUpdateCalls = 0
  let operationUpdateCalls = 0
  let blockedOrderUpdates = 0
  let rollbackEvidenceReads = 0

  const rollbackConnection = {
    async startSession() {
      startedSessions++

      const session = await mongoose.connection.startSession()

      const originalAbort =
        session.abortTransaction.bind(session)
      const originalCommit =
        session.commitTransaction.bind(session)

      session.abortTransaction = async (...args) => {
        abortCalls++
        return originalAbort(...args)
      }

      session.commitTransaction = async (...args) => {
        commitCallsBeforeFailure++
        return originalCommit(...args)
      }

      return session
    }
  }

  const rollbackReservationModel = {
    findOne: (...args) => Reservation.findOne(...args),
    updateOne: async (...args) => {
      reservationUpdateCalls++
      return Reservation.updateOne(...args)
    }
  }

  const rollbackOperationModel = {
    findOne: (...args) => PaymentOperation.findOne(...args),
    updateOne: async (...args) => {
      operationUpdateCalls++
      return PaymentOperation.updateOne(...args)
    }
  }

  const rollbackOrderModel = {
    findById: (...args) => Order.findById(...args),
    findOne: (...args) => Order.findOne(...args),
    updateOne: async () => {
      blockedOrderUpdates++
      throw new Error("SIMULATED_PRE_COMMIT_ORDER_FAILURE")
    }
  }

  await assert.rejects(
    reconcileV3ProductionPaymentTrusted({
      orderId: rollbackId,
      testDependencies: {
        ...testDependencies,
        connection: rollbackConnection,
        Order: rollbackOrderModel,
        Reservation: rollbackReservationModel,
        PaymentOperation: rollbackOperationModel,
        readSquareEvidence: async ({ squareOrderId }) => {
          rollbackEvidenceReads++

          assert.equal(
            squareOrderId,
            rollbackSquareOrderId
          )

          return {
            payment: {
              ...payment,
              id: rollbackPaymentId,
              order_id: rollbackSquareOrderId
            },
            squareOrder: {
              ...squareOrder,
              id: rollbackSquareOrderId,
              reference_id: rollbackReference
            }
          }
        }
      }
    }),
    /SIMULATED_PRE_COMMIT_ORDER_FAILURE/
  )

  const rollbackAfter = await readRollbackState()

  assert.deepEqual(rollbackAfter, rollbackBefore)

  assert.equal(startedSessions, 1)
  assert.equal(abortCalls, 1)
  assert.equal(commitCallsBeforeFailure, 0)
  assert.equal(reservationUpdateCalls, 1)
  assert.equal(operationUpdateCalls, 1)
  assert.equal(blockedOrderUpdates, 1)
  assert.equal(rollbackEvidenceReads, 1)

  assert.equal(rollbackAfter.order.status, "payment_required")
  assert.equal(rollbackAfter.order.paymentStatus, "unpaid")
  assert.equal(
    rollbackAfter.reservation.status,
    "claim_pending"
  )
  assert.equal(
    rollbackAfter.operation.status,
    "reconciliation_required"
  )

  console.log("PASS: Pre-commit failure rolled back all records")
  console.log("PASS: Exactly one transaction abort")
  console.log("PASS: No commit attempt after pre-commit failure")
  console.log("PASS: No automatic recording retry")


  // The rollback fixture remains unpaid after Step 198.
  // Attempt recording again with a real MongoDB session.
  // Replace commitTransaction with an abort followed by an
  // ambiguous error: the recorder must inspect durable state.
  let abortedCommitCalls = 0
  let abortedSessions = 0
  let abortedEvidenceReads = 0

  const abortInsteadOfCommitConnection = {
    async startSession() {
      abortedSessions++

      const session = await mongoose.connection.startSession()
      const actualAbort = session.abortTransaction.bind(session)

      session.commitTransaction = async () => {
        abortedCommitCalls++
        await actualAbort()

        const error = new Error("SIMULATED_COMMIT_ACK_UNKNOWN")
        error.hasErrorLabel = label =>
          label === "UnknownTransactionCommitResult"

        throw error
      }

      return session
    }
  }

  const beforeAmbiguousAbort = await readRollbackState()

  const ambiguousAbortResult =
    await reconcileV3ProductionPaymentTrusted({
      orderId: rollbackId,
      testDependencies: {
        ...testDependencies,
        connection: abortInsteadOfCommitConnection,
        readSquareEvidence: async ({ squareOrderId }) => {
          abortedEvidenceReads++
          assert.equal(squareOrderId, rollbackSquareOrderId)

          return {
            payment: {
              ...payment,
              id: rollbackPaymentId,
              order_id: rollbackSquareOrderId
            },
            squareOrder: {
              ...squareOrder,
              id: rollbackSquareOrderId,
              reference_id: rollbackReference
            }
          }
        }
      }
    })

  assert.equal(ambiguousAbortResult.recorded, false)
  assert.equal(ambiguousAbortResult.outcome, "unknown")
  assert.equal(
    ambiguousAbortResult.reason,
    "PAYMENT_NOT_RECORDED"
  )
  assert.equal(ambiguousAbortResult.retryAuthorized, false)
  assert.equal(
    ambiguousAbortResult.squareCreationAuthorized,
    false
  )
  assert.equal(
    ambiguousAbortResult.databaseWriteAuthorized,
    false
  )

  assert.equal(abortedSessions, 1)
  assert.equal(abortedCommitCalls, 1)
  assert.equal(abortedEvidenceReads, 1)
  assert.deepEqual(await readRollbackState(), beforeAmbiguousAbort)

  console.log("PASS: Aborted ambiguous commit remains unresolved")
  console.log("PASS: No durable recording after ambiguous abort")
  console.log("PASS: One commit attempt, no automatic retry")


  // Diagnostic: fail before commit, then fail session cleanup.
  // This checks which error the recorder exposes.
  const beforeCleanupFailure = await readRollbackState()

  let cleanupSessions = 0
  let cleanupAborts = 0
  let cleanupCommits = 0
  let cleanupEnds = 0

  const cleanupFailureConnection = {
    async startSession() {
      cleanupSessions++

      const session = await mongoose.connection.startSession()

      const originalAbort =
        session.abortTransaction.bind(session)
      const originalCommit =
        session.commitTransaction.bind(session)
      const originalEnd =
        session.endSession.bind(session)

      session.abortTransaction = async (...args) => {
        cleanupAborts++
        return originalAbort(...args)
      }

      session.commitTransaction = async (...args) => {
        cleanupCommits++
        return originalCommit(...args)
      }

      session.endSession = async (...args) => {
        cleanupEnds++
        await originalEnd(...args)
        throw new Error("SIMULATED_SESSION_CLEANUP_FAILURE")
      }

      return session
    }
  }

  let exposedCleanupError

  try {
    await reconcileV3ProductionPaymentTrusted({
      orderId: rollbackId,
      testDependencies: {
        ...testDependencies,
        connection: cleanupFailureConnection,
        Order: rollbackOrderModel,
        readSquareEvidence: async ({ squareOrderId }) => {
          assert.equal(squareOrderId, rollbackSquareOrderId)

          return {
            payment: {
              ...payment,
              id: rollbackPaymentId,
              order_id: rollbackSquareOrderId
            },
            squareOrder: {
              ...squareOrder,
              id: rollbackSquareOrderId,
              reference_id: rollbackReference
            }
          }
        }
      }
    })
  } catch (error) {
    exposedCleanupError = error
  }

  assert.ok(exposedCleanupError)
  assert.equal(
    exposedCleanupError.message,
    "SIMULATED_PRE_COMMIT_ORDER_FAILURE"
  )

  assert.equal(cleanupSessions, 1)
  assert.equal(cleanupAborts, 1)
  assert.equal(cleanupCommits, 0)
  assert.equal(cleanupEnds, 1)
  assert.deepEqual(
    await readRollbackState(),
    beforeCleanupFailure
  )

  console.log("PASS: Session cleanup error reproduced")
  console.log("PASS: Pre-commit transaction still aborted")
  console.log("PASS: Cleanup failure caused no durable writes")
  console.log(
    "PASS: Original transaction error survives cleanup failure"
  )

  console.log("TRUSTED V3 RECONCILIATION MONGODB: PASSED")
  console.log("DATABASE: ISOLATED REPLICA SET")
  console.log("SQUARE: SYNTHETIC EVIDENCE ONLY")
} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}

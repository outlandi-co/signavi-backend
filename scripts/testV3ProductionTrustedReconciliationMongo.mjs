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

  console.log("TRUSTED V3 RECONCILIATION MONGODB: PASSED")
  console.log("DATABASE: ISOLATED REPLICA SET")
  console.log("SQUARE: SYNTHETIC EVIDENCE ONLY")
} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}

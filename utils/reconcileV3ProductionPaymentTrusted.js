import {
  inspectV3TrustedReconciliationOutcome
} from "./inspectV3TrustedReconciliationOutcome.js"
﻿import mongoose from "mongoose"

import {
  verifyV3ProductionWebhookPaymentBinding
} from "./smartShippingV3ProductionWebhookPaymentBinding.js"

import {
  createV3ProductionOrderEvidenceReader
} from "./createV3ProductionOrderEvidenceReader.js"

/*
 * Trusted V3 reconciliation implementation.
 *
 * IMPORTANT:
 * Production activation is intentionally disabled.
 *
 * A test may supply isolated dependencies. Production callers
 * cannot inject Square clients, models, verification results,
 * or transaction connections.
 *
 * This module does not create Square payments.
 */
const PRODUCTION_RECORDING_ACTIVATED = false

export async function reconcileV3ProductionPaymentTrusted({
  orderId,
  testDependencies
} = {}) {
  const isTest = process.env.NODE_ENV === "test"

  if (!isTest && !PRODUCTION_RECORDING_ACTIVATED) {
    throw new Error("PRODUCTION_RECONCILIATION_DISABLED")
  }

  if (!isTest && testDependencies !== undefined) {
    throw new Error("PRODUCTION_DEPENDENCY_INJECTION_FORBIDDEN")
  }

  const id = String(orderId ?? "").toLowerCase()

  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new Error("INVALID_ORDER_ID")
  }

  if (!isTest) {
    // Production wiring requires explicit activation review.
    throw new Error("PRODUCTION_RECONCILIATION_NOT_ACTIVATED")
  }

  const {
    connection,
    Order,
    Reservation,
    PaymentOperation,
    readSquareEvidence,
    expectedLocationId
  } = testDependencies ?? {}

  if (
    typeof connection?.startSession !== "function" ||
    typeof Order?.findById !== "function" ||
    typeof Order?.findOne !== "function" ||
    typeof Order?.updateOne !== "function" ||
    typeof Reservation?.findOne !== "function" ||
    typeof Reservation?.updateOne !== "function" ||
    typeof PaymentOperation?.findOne !== "function" ||
    typeof PaymentOperation?.updateOne !== "function" ||
    typeof readSquareEvidence !== "function" ||
    typeof expectedLocationId !== "string" ||
    !expectedLocationId.trim()
  ) {
    throw new Error("TRUSTED_TEST_DEPENDENCIES_REQUIRED")
  }

  const configuredLocationId = String(
    process.env.SQUARE_PRODUCTION_LOCATION_ID || ""
  ).trim()

  if (
    !configuredLocationId ||
    expectedLocationId !== configuredLocationId
  ) {
    throw new Error("PRODUCTION_LOCATION_CONFIGURATION_MISMATCH")
  }

  const [order, operation] = await Promise.all([
    Order.findById(id).lean(),
    PaymentOperation.findOne({
      environment: "production",
      orderId: id
    }).lean()
  ])

  if (!order || !operation) {
    throw new Error("PRODUCTION_PURCHASE_RECORD_MISSING")
  }

  if (
    String(order._id) !== id ||
    String(operation.orderId) !== id ||
    operation.environment !== "production" ||
    typeof operation.squareOrderId !== "string" ||
    !operation.squareOrderId
  ) {
    throw new Error("PRODUCTION_PURCHASE_IDENTITY_MISMATCH")
  }

  // Square order identity is taken from durable application state,
  // never from an HTTP request or caller-supplied binding.
  const evidence = await readSquareEvidence({
    squareOrderId: operation.squareOrderId
  })

  if (!evidence?.payment || !evidence?.squareOrder) {
    throw new Error("TRUSTED_SQUARE_EVIDENCE_MISSING")
  }

  const binding = verifyV3ProductionWebhookPaymentBinding({
    order,
    operation,
    payment: evidence.payment,
    squareOrder: evidence.squareOrder,
    expectedLocationId
  })

  if (binding.bindingVerified !== true) {
    throw new Error("PRODUCTION_PAYMENT_VERIFICATION_FAILED")
  }

  if (binding.exactPaidReplay === true) {
    return Object.freeze({
      recorded: false,
      replay: true,
      reason: "EXACT_PAID_REPLAY",
      squareCreationAuthorized: false,
      retryAuthorized: false
    })
  }

  const purchaseKey = `signavi-v3-production-purchase-${id}`
  const session = await connection.startSession()

  let recorded = false
  let commitAttempted = false
  let sessionClosed = false

  try {
    session.startTransaction({
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
      maxCommitTimeMS: 5000
    })

    await (async () => {
      recorded = false

      const currentOrder = await Order.findOne({
        _id: id,
        squareEnvironment: "production"
      }).session(session)

      const reservation = await Reservation.findOne({
        environment: "production",
        orderId: id,
        purchaseKey
      }).session(session)

      const currentOperation = await PaymentOperation.findOne({
        environment: "production",
        orderId: id,
        idempotencyKey: purchaseKey
      }).session(session)

      if (!currentOrder || !reservation || !currentOperation) {
        throw new Error("REQUIRED_PURCHASE_RECORD_MISSING")
      }

      if (
        currentOrder.status !== "payment_required" ||
        currentOrder.paymentStatus !== "unpaid" ||
        currentOrder.squareExpectedAmountCents !== binding.amountCents ||
        (currentOrder.squarePaymentId &&
          currentOrder.squarePaymentId !== binding.squarePaymentId) ||
        (currentOrder.squareOrderId &&
          currentOrder.squareOrderId !== binding.squareOrderId) ||
        reservation.status !== "claim_pending" ||
        !reservation.attemptClaimedAt ||
        reservation.idempotencyKey !== purchaseKey ||
        reservation.claimedByDocumentType !== "order" ||
        String(reservation.claimedByDocumentId) !== id ||
        currentOperation.status !== "reconciliation_required" ||
        !currentOperation.squareCreationAttemptClaimedAt ||
        currentOperation.amountCents !== binding.amountCents ||
        currentOperation.squareOrderId !== binding.squareOrderId
      ) {
        throw new Error("INCONSISTENT_PURCHASE_STATE")
      }

      const r = await Reservation.updateOne({
        _id: reservation._id,
        environment: "production",
        status: "claim_pending",
        idempotencyKey: purchaseKey,
        claimedByDocumentType: "order",
        claimedByDocumentId: new mongoose.Types.ObjectId(id),
        attemptClaimedAt: { $ne: null }
      }, {
        $currentDate: { updatedAt: true }
      }, { session })

      if (r.matchedCount !== 1) {
        throw new Error("RESERVATION_CHANGED")
      }

      const p = await PaymentOperation.updateOne({
        _id: currentOperation._id,
        environment: "production",
        idempotencyKey: purchaseKey,
        status: "reconciliation_required",
        squareOrderId: binding.squareOrderId,
        amountCents: binding.amountCents,
        squareCreationAttemptClaimedAt: { $ne: null }
      }, {
        $set: { status: "completed" },
        $currentDate: { updatedAt: true }
      }, { session })

      if (p.matchedCount !== 1) {
        throw new Error("PAYMENT_OPERATION_CHANGED")
      }

      const o = await Order.updateOne({
        _id: new mongoose.Types.ObjectId(id),
        squareEnvironment: "production",
        status: "payment_required",
        paymentStatus: "unpaid",
        squareExpectedAmountCents: binding.amountCents,
        squarePaymentId: { $in: [null, ""] },
        squareOrderId: {
          $in: [null, "", binding.squareOrderId]
        }
      }, {
        $set: {
          status: "paid",
          paymentStatus: "paid",
          paymentMethod: "Square",
          squarePaymentId: binding.squarePaymentId,
          squareOrderId: binding.squareOrderId,
          paidAt: new Date()
        }
      }, { session })

      if (o.modifiedCount !== 1) {
        throw new Error("ORDER_PAYMENT_UPDATE_BLOCKED")
      }

      recorded = true
    })()

    commitAttempted = true
    await session.commitTransaction()

    return Object.freeze({
      recorded,
      replay: false,
      purchaseKey,
      squareCreationAuthorized: false,
      retryAuthorized: false
    })
} catch (error) {
    if (!commitAttempted) {
      // Pre-commit failure: abort without attempting recovery
      // or another recording transaction.
      if (session.inTransaction()) {
        try {
          await session.abortTransaction()
        } catch {
          // Preserve the original transaction error.
        }
      }

      throw error
    }

    // Any failure after commitTransaction was attempted
    // is treated as potentially ambiguous, even without
    // a MongoDB error label.
    try {
      await session.endSession()
      sessionClosed = true
    } catch {
      return Object.freeze({
        recorded: false,
        outcome: "unknown",
        reason: "SESSION_CLOSE_FAILED",
        databaseWriteAuthorized: false,
        squareCreationAuthorized: false,
        retryAuthorized: false
      })
    }

    const durable =
      await inspectV3TrustedReconciliationOutcome({
        orderId: id,
        squarePaymentId: binding.squarePaymentId,
        squareOrderId: binding.squareOrderId,
        amountCents: binding.amountCents,
        Order,
        Reservation,
        PaymentOperation
      })

    return Object.freeze({
      recorded: false,
      outcome: durable.outcome,
      reason: durable.reason,
      databaseWriteAuthorized: false,
      squareCreationAuthorized: false,
      retryAuthorized: false
    })
  } finally {
    if (!sessionClosed) {
      try {
        await session.endSession()
      } catch {
        // Cleanup must not mask a transaction error or
        // replace an already determined reconciliation outcome.
      }
    }
  }
}

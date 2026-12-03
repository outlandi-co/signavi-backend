/**
 * TEST-ONLY read-only recovery inspection.
 *
 * Reads Order, Reservation, and PaymentOperation from
 * one MongoDB snapshot transaction.
 *
 * No Square calls, database writes, or recording retries.
 */
export async function inspectV3TrustedReconciliationOutcome({
  orderId,
  squarePaymentId,
  squareOrderId,
  amountCents,
  Order,
  Reservation,
  PaymentOperation
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECONCILIATION_DISABLED")
  }

  const id = String(orderId ?? "").toLowerCase()

  if (
    !/^[0-9a-f]{24}$/.test(id) ||
    typeof squarePaymentId !== "string" ||
    !squarePaymentId.trim() ||
    typeof squareOrderId !== "string" ||
    !squareOrderId.trim() ||
    !Number.isSafeInteger(amountCents) ||
    amountCents < 1 ||
    typeof Order?.findById !== "function" ||
    typeof Reservation?.findOne !== "function" ||
    typeof PaymentOperation?.findOne !== "function" ||
    typeof Order?.db?.startSession !== "function" ||
    Order.db !== Reservation?.db ||
    Order.db !== PaymentOperation?.db
  ) {
    throw new Error("RECOVERY_INPUT_INVALID")
  }

  const result = (outcome, reason) => Object.freeze({
    outcome,
    reason,
    recorded: false,
    databaseWriteAuthorized: false,
    paymentCreationAuthorized: false,
    retryAuthorized: false
  })

  const purchaseKey = `signavi-v3-production-purchase-${id}`

  let order
  let reservation
  let operation
  let session

  try {
    session = await Order.db.startSession()

    session.startTransaction({
      readConcern: { level: "snapshot" },
      readPreference: "primary"
    })

    // Sequential queries: MongoDB does not support parallel
    // operations on the same transaction session.
    order = await Order.findById(id)
      .session(session)
      .lean()

    reservation = await Reservation.findOne({
      environment: "production",
      orderId: id,
      purchaseKey
    })
      .session(session)
      .lean()

    operation = await PaymentOperation.findOne({
      environment: "production",
      orderId: id,
      idempotencyKey: purchaseKey
    })
      .session(session)
      .lean()

    // No commit. End the read-only snapshot transaction.
    await session.abortTransaction()
  } catch {
    return result("unknown", "DATABASE_SNAPSHOT_LOOKUP_FAILED")
  } finally {
    if (session) {
      if (session.inTransaction()) {
        try {
          await session.abortTransaction()
        } catch {
          // Snapshot read failed; never attempt a write.
        }
      }

      await session.endSession().catch(() => {})
    }
  }

  if (!order || !reservation || !operation) {
    return result("unknown", "PURCHASE_RECORD_MISSING")
  }

  if (
    String(order._id) !== id ||
    order.squareEnvironment !== "production" ||
    String(operation.orderId) !== id ||
    operation.environment !== "production" ||
    operation.idempotencyKey !== purchaseKey ||
    String(reservation.orderId) !== id ||
    reservation.environment !== "production" ||
    reservation.purchaseKey !== purchaseKey ||
    reservation.idempotencyKey !== purchaseKey ||
    reservation.claimedByDocumentType !== "order" ||
    String(reservation.claimedByDocumentId) !== id ||
    reservation.status !== "claim_pending" ||
    !reservation.attemptClaimedAt
  ) {
    return result(
      "hold",
      "PURCHASE_IDENTITY_OR_RESERVATION_MISMATCH"
    )
  }

  if (
    order.squareExpectedAmountCents !== amountCents ||
    operation.amountCents !== amountCents ||
    operation.squareOrderId !== squareOrderId
  ) {
    return result("hold", "PAYMENT_AMOUNT_OR_ORDER_MISMATCH")
  }

  if (
    order.status === "paid" &&
    order.paymentStatus === "paid"
  ) {
    if (
      order.squarePaymentId === squarePaymentId &&
      order.squareOrderId === squareOrderId &&
      operation.status === "completed"
    ) {
      return result(
        "matching_payment_recorded",
        "EXACT_DURABLE_THREE_RECORD_MATCH"
      )
    }

    return result("hold", "CONFLICTING_PAID_STATE")
  }

  if (
    order.status === "payment_required" &&
    order.paymentStatus === "unpaid"
  ) {
    if (
      operation.status === "reconciliation_required" &&
      !order.squarePaymentId &&
      (
        !order.squareOrderId ||
        order.squareOrderId === squareOrderId
      )
    ) {
      return result("unknown", "PAYMENT_NOT_RECORDED")
    }

    return result("hold", "INCONSISTENT_UNPAID_STATE")
  }

  return result("hold", "UNEXPECTED_ORDER_STATE")
}

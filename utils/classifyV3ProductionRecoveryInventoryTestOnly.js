import {
  createV3SquareSafeCheckoutReference
} from "./smartShippingV3CheckoutReference.js"

/**
 * Test-only, read-only V3 recovery classification.
 *
 * Classification does not establish authoritative Square
 * payment completion. It cannot authorize writes or retries.
 */
export function classifyV3ProductionRecoveryInventory({ order, reservation, operation }) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECOVERY_INVENTORY_DISABLED")
  }

  const blocked = (classification, reason) =>
    Object.freeze({
      classification,
      reason,
      customerPaymentConfirmed: false,
      squareCreationAuthorized: false,
      databaseWriteAuthorized: false,
      retryAuthorized: false
    })

  if (!order || !reservation || !operation) {
    return blocked("inconsistent_records", "RECORD_MISSING")
  }

  const id = String(order._id).toLowerCase()
  const key = `signavi-v3-production-purchase-${id}`

  if (
    order.squareEnvironment !== "production" ||
    reservation.environment !== "production" ||
    operation.environment !== "production" ||
    String(reservation.orderId) !== id ||
    String(operation.orderId) !== id ||
    reservation.purchaseKey !== key ||
    reservation.idempotencyKey !== key ||
    operation.idempotencyKey !== key
  ) {
    return blocked(
      "inconsistent_records",
      "PRODUCTION_IDENTITY_MISMATCH"
    )
  }

  const expectedReference =
    createV3SquareSafeCheckoutReference({ orderId: id })

  if (
    !/^[0-9a-f]{24}$/.test(id) ||
    !Number.isSafeInteger(order.squareExpectedAmountCents) ||
    order.squareExpectedAmountCents < 1 ||
    operation.amountCents !== order.squareExpectedAmountCents ||
    order.currency !== "USD" ||
    operation.checkoutReferenceId !== expectedReference
  ) {
    return blocked(
      "inconsistent_records",
      "PRODUCTION_PAYMENT_DETAILS_MISMATCH"
    )
  }

  if (
    order.squareOrderId &&
    order.squareOrderId !== operation.squareOrderId
  ) {
    return blocked(
      "inconsistent_records",
      "CONFLICTING_SQUARE_ORDER_IDENTITY"
    )
  }

  if (
    order.status === "paid" &&
    order.paymentStatus === "paid" &&
    operation.status === "completed" &&
    typeof order.squarePaymentId === "string" &&
    order.squarePaymentId.length > 0 &&
    order.squareOrderId === operation.squareOrderId &&
    ["claim_pending", "completed"].includes(
      reservation.status
    )
  ) {
    return blocked(
      "recorded_consistent",
      "DURABLE_PAYMENT_STATE_ALIGNED"
    )
  }

  if (
    order.status === "payment_required" &&
    order.paymentStatus === "unpaid" &&
    operation.status === "reconciliation_required" &&
    reservation.status === "claim_pending" &&
    !order.squarePaymentId
  ) {
    if (
      typeof operation.squareOrderId === "string" &&
      operation.squareOrderId.length > 0
    ) {
      return blocked(
        "payment_evidence_required",
        "SQUARE_ORDER_REQUIRES_PAYMENT_VERIFICATION"
      )
    }

    return blocked(
      "checkout_unresolved",
      "CHECKOUT_OUTCOME_NOT_ESTABLISHED"
    )
  }

  return blocked(
    "inconsistent_records",
    "UNEXPECTED_PAYMENT_STATE"
  )
}

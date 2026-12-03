import {
  verifyV3ProductionWebhookPaymentBinding
} from "./smartShippingV3ProductionWebhookPaymentBinding.js"

/**
 * ISOLATED TEST ONLY.
 *
 * Coordinates stored purchase identity, Square evidence,
 * and the existing production payment verifier.
 *
 * No database writes, Square payment creation, or recording.
 * No live production execution.
 */
export async function coordinateV3ProductionReconciliationIsolated({
  orderId,
  Order,
  PaymentOperation,
  readSquareEvidence
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("ISOLATED_TEST_ONLY")
  }

  const id = String(orderId ?? "").toLowerCase()

  if (
    !/^[0-9a-f]{24}$/.test(id) ||
    typeof Order?.findById !== "function" ||
    typeof PaymentOperation?.findOne !== "function" ||
    typeof readSquareEvidence !== "function"
  ) {
    throw new Error("TRUSTED_COORDINATOR_DEPENDENCIES_REQUIRED")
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
    String(order._id).toLowerCase() !== id ||
    String(operation.orderId).toLowerCase() !== id ||
    operation.environment !== "production" ||
    typeof operation.squareOrderId !== "string" ||
    !operation.squareOrderId.trim()
  ) {
    throw new Error("PRODUCTION_PURCHASE_IDENTITY_MISMATCH")
  }

  // Square identity comes exclusively from the stored operation.
  const evidence = await readSquareEvidence({
    squareOrderId: operation.squareOrderId
  })

  if (!evidence?.payment || !evidence?.squareOrder) {
    throw new Error("TRUSTED_SQUARE_EVIDENCE_MISSING")
  }

  const expectedLocationId =
    process.env.SQUARE_PRODUCTION_LOCATION_ID

  // The existing verifier performs the authoritative binding checks.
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

  // Verification is NOT permission to write.
  return Object.freeze({
    verified: true,
    orderId: id,
    amountCents: operation.amountCents,
    squareOrderId: binding.squareOrderId,
    squarePaymentId: binding.squarePaymentId,
    exactPaidReplay: binding.exactPaidReplay === true,
    databaseWriteAuthorized: false,
    paymentCreationAuthorized: false,
    retryAuthorized: false,
    recorded: false
  })
}

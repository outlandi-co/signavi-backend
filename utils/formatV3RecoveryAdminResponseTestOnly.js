/**
 * TEST ONLY.
 *
 * Strict allowlist for administrator recovery responses.
 * No Square request, payment action or database mutation.
 */

const classifications = new Set([
  "initial_checkout_pending",
  "checkout_attempt_uncertain",
  "checkout_unresolved",
  "payment_evidence_required",
  "recorded_consistent",
  "inconsistent_records"
])

const reasons = new Set([
  "INITIAL_CHECKOUT_NOT_CLAIMED",
  "CLAIMED_CHECKOUT_OUTCOME_UNCERTAIN",
  "CHECKOUT_OUTCOME_NOT_ESTABLISHED",
  "SQUARE_ORDER_REQUIRES_PAYMENT_VERIFICATION",
  "DURABLE_PAYMENT_STATE_ALIGNED",
  "RECORD_MISSING",
  "PRODUCTION_IDENTITY_MISMATCH",
  "PRODUCTION_PAYMENT_DETAILS_MISMATCH",
  "CONFLICTING_SQUARE_ORDER_IDENTITY",
  "UNEXPECTED_PAYMENT_STATE"
])

const validCount = value =>
  Number.isSafeInteger(value) && value >= 0

export function formatV3RecoveryAdminResponseTestOnly(
  inventory
) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECOVERY_ADMIN_FORMAT_DISABLED")
  }

  if (
    !inventory ||
    typeof inventory !== "object" ||
    typeof inventory.coverageComplete !== "boolean" ||
    inventory.authoritativeSquareEvidence !== false ||
    inventory.databaseWriteAuthorized !== false ||
    inventory.squareCreationAuthorized !== false ||
    inventory.retryAuthorized !== false ||
    !validCount(inventory.sourceTotals?.reservations) ||
    !validCount(inventory.sourceTotals?.operations) ||
    !Array.isArray(inventory.items) ||
    !validCount(inventory.returned) ||
    inventory.returned !== inventory.items.length
  ) {
    throw new Error("INVALID_RECOVERY_INVENTORY")
  }

  const sourceTotals = {
    reservations: inventory.sourceTotals.reservations,
    operations: inventory.sourceTotals.operations
  }

  if (!inventory.coverageComplete) {
    return {
      success: true,
      data: {
        coverageComplete: false,
        warning: "INCOMPLETE_SOURCE_COVERAGE",
        authoritativeSquareEvidence: false,
        sourceTotals,
        cases: []
      }
    }
  }

  if (inventory.items.length > 200) {
    throw new Error("RECOVERY_CASE_LIMIT_EXCEEDED")
  }

  const seen = new Set()

  const cases = inventory.items.map(item => {
    const orderId = item?.orderId

    if (
      typeof orderId !== "string" ||
      !/^[a-f0-9]{24}$/.test(orderId) ||
      seen.has(orderId) ||
      !classifications.has(item.classification) ||
      typeof item.reason !== "string" ||
      item.customerPaymentConfirmed !== false ||
      item.databaseWriteAuthorized !== false ||
      item.squareCreationAuthorized !== false ||
      item.retryAuthorized !== false
    ) {
      throw new Error("INVALID_RECOVERY_CASE")
    }

    seen.add(orderId)

    return {
      orderId,
      classification: item.classification,
      reason: reasons.has(item.reason)
        ? item.reason
        : "UNSPECIFIED_REVIEW_REQUIRED"
    }
  })

  return {
    success: true,
    data: {
      coverageComplete: true,
      warning: null,
      authoritativeSquareEvidence: false,
      sourceTotals,
      cases
    }
  }
}
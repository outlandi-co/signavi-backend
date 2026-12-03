import {
  createV3ProductionOrderEvidenceReader
} from "./createV3ProductionOrderEvidenceReader.js"

import {
  reconcileV3ProductionPaymentTrusted
} from "./reconcileV3ProductionPaymentTrusted.js"

/**
 * Trusted reconciliation adapter.
 *
 * Production recording remains explicitly disabled.
 * Test-only dependency injection is not an activation path.
 *
 * The Square payment identity is resolved by the
 * server-owned evidence reader, not by the caller.
 */
export function createV3TrustedReconciliationAdapter({
  testClient,
  testDependencies
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECONCILIATION_DISABLED")
  }

  if (!testDependencies || !testClient) {
    throw new Error("TRUSTED_TEST_ADAPTER_DEPENDENCIES_REQUIRED")
  }

  const reader = createV3ProductionOrderEvidenceReader({
    testClient
  })

  return Object.freeze({
    async reconcile({ orderId } = {}) {
      return reconcileV3ProductionPaymentTrusted({
        orderId,
        testDependencies: {
          ...testDependencies,
          readSquareEvidence: request =>
            reader.readEvidence(request)
        }
      })
    }
  })
}

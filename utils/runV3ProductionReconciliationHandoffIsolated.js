
import {
  recoverV3ProductionUncertainRecordingIsolated
} from "./recoverV3ProductionUncertainRecordingIsolated.js"
﻿import {
  coordinateV3ProductionReconciliationIsolated
} from "./coordinateV3ProductionReconciliationIsolated.js"

import {
  recordV3ProductionVerifiedEntryIsolated
} from "./recordV3ProductionVerifiedEntryIsolated.js"

/**
 * TEST-ONLY reconciliation handoff.
 *
 * This function is not a production payment endpoint.
 * It must not be called from an Express route or webhook.
 *
 * Square evidence is verified independently by both
 * the coordinator and the verified-entry recorder.
 *
 * Only the existing transactional recorder may write.
 */
export async function runV3ProductionReconciliationHandoffIsolated({
  orderId,
  connection,
  Order,
  Reservation,
  PaymentOperation,
  readSquareEvidence,
  expectedLocationId
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("ISOLATED_TEST_ONLY")
  }

  if (
    !connection ||
    typeof Order?.findById !== "function" ||
    !Reservation ||
    typeof PaymentOperation?.findOne !== "function" ||
    typeof readSquareEvidence !== "function" ||
    typeof expectedLocationId !== "string" ||
    !expectedLocationId.trim()
  ) {
    throw new Error("TRUSTED_HANDOFF_DEPENDENCIES_REQUIRED")
  }

  const configuredLocationId = String(
    process.env.SQUARE_PRODUCTION_LOCATION_ID || ""
  ).trim()

  if (
    !configuredLocationId ||
    configuredLocationId !== expectedLocationId.trim()
  ) {
    throw new Error("PRODUCTION_LOCATION_CONFIGURATION_MISMATCH")
  }

  // First boundary: stored identity and Square evidence.
  // No payment write is authorized by this result.
  const verification =
    await coordinateV3ProductionReconciliationIsolated({
      orderId,
      Order,
      PaymentOperation,
      readSquareEvidence
    })

  if (
    verification?.verified !== true ||
    verification?.databaseWriteAuthorized !== false ||
    verification?.paymentCreationAuthorized !== false ||
    verification?.retryAuthorized !== false
  ) {
    throw new Error("COORDINATOR_VERIFICATION_REQUIRED")
  }

  // Second independent boundary:
  // reread purchase state and Square evidence, verify the
  // binding again, then delegate to the existing transaction.
  //
  // Never accept a caller-provided verifiedBinding.

  if (
    !Number.isSafeInteger(verification.amountCents) ||
    verification.amountCents < 1 ||
    !verification.squarePaymentId ||
    !verification.squareOrderId
  ) {
    throw new Error("VERIFIED_RECOVERY_IDENTITY_REQUIRED")
  }

  // The verified-entry recorder independently retrieves and
  // checks evidence. Never pass it a caller-supplied binding.
  const attemptRecording = () =>
    recordV3ProductionVerifiedEntryIsolated({
      orderId,
      connection,
      Order,
      Reservation,
      PaymentOperation,
      lookupSquareEvidence: readSquareEvidence,
      expectedLocationId
    })

  // Exact paid replays are read-only and must not be classified
  // as a new recording attempt.
  if (verification.exactPaidReplay === true) {
    const recording = await attemptRecording()

    if (recording?.replay !== true || recording.recorded !== false) {
      throw new Error("PAID_REPLAY_VERIFICATION_FAILED")
    }

    return Object.freeze({
      verification,
      recording,
      recovery: null,
      squareCreationAuthorized: false,
      retryAuthorized: false
    })
  }

  let recording = null

  // One recording attempt only. On failure, the existing
  // recovery module reads durable order state once.
  const recovery =
    await recoverV3ProductionUncertainRecordingIsolated({
      orderId,
      Order,
      squarePaymentId: verification.squarePaymentId,
      squareOrderId: verification.squareOrderId,
      amountCents: verification.amountCents,
      attemptRecording: async () => {
        recording = await attemptRecording()
        return recording
      }
    })

  // "unknown" and "hold" are not permission to record
  // or create another payment.
  return Object.freeze({
    verification,
    recording,
    recovery,
    squareCreationAuthorized: false,
    retryAuthorized: false
  })

  // Do not retry uncertain recording failures here.
  // Such outcomes require durable-state recovery.
  return Object.freeze({
    verification,
    recording,
    squareCreationAuthorized: false,
    retryAuthorized: false
  })
}

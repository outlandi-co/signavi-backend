import {
  inspectV3TrustedReconciliationOutcome
} from "./inspectV3TrustedReconciliationOutcome.js"

/**
 * Test-only single-attempt recording recovery.
 *
 * Never initiates Square payments.
 * Never retries a recording attempt.
 * Does not write during recovery.
 */
export async function recoverV3TrustedRecordingAcknowledgement({
  attemptRecording,
  recoveryInput
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECONCILIATION_DISABLED")
  }

  if (
    typeof attemptRecording !== "function" ||
    !recoveryInput ||
    typeof recoveryInput !== "object"
  ) {
    throw new Error("RECOVERY_DEPENDENCIES_REQUIRED")
  }

  const result = (outcome, reason) => Object.freeze({
    outcome,
    reason,
    databaseWriteAuthorized: false,
    paymentCreationAuthorized: false,
    retryAuthorized: false
  })

  try {
    const recording = await attemptRecording()

    if (recording?.recorded === true) {
      return result("recorded", "RECORDING_ACKNOWLEDGED")
    }

    if (recording?.replay === true) {
      return result("unknown", "REPLAY_RESULT_UNCONFIRMED")
    }

    return result("unknown", "RECORDING_RESULT_UNCONFIRMED")
  } catch {
    // Exactly one durable-state inspection; no second write attempt.
    const durable = await inspectV3TrustedReconciliationOutcome(
      recoveryInput
    )

    return result(durable.outcome, durable.reason)
  }
}

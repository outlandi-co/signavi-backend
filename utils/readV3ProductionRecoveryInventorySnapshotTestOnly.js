import {
  readV3ProductionRecoveryInventoryTestOnly
} from "./readV3ProductionRecoveryInventoryTestOnly.js"

/**
 * TEST ONLY.
 *
 * Owns a read-only snapshot transaction against an injected
 * disposable MongoDB connection.
 *
 * Never commits a transaction, creates payments, or writes data.
 */
export async function readV3ProductionRecoveryInventorySnapshotTestOnly({
  connection,
  orderCollection,
  reservationCollection,
  operationCollection,
  limit = 25
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECOVERY_INVENTORY_DISABLED")
  }

  if (typeof connection?.getClient !== "function") {
    throw new Error("MONGODB_CONNECTION_REQUIRED")
  }

  const session = connection.getClient().startSession()

  let primaryError = null

  try {
    session.startTransaction({
      readConcern: { level: "snapshot" },
      readPreference: "primary"
    })

    return await readV3ProductionRecoveryInventoryTestOnly({
      orderCollection,
      reservationCollection,
      operationCollection,
      limit,
      session
    })
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    try {
      if (session.inTransaction()) {
        await session.abortTransaction()
      }
    } catch (error) {
      if (!primaryError) {
        primaryError = error
      }
    }

    try {
      await session.endSession()
    } catch (error) {
      if (!primaryError) {
        primaryError = error
      }
    }

    // A successful inventory read must not hide cleanup failure.
    // An original read failure retains priority.
    if (primaryError) {
      throw primaryError
    }
  }
}
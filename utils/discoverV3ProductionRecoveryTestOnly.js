import {
  classifyV3ProductionRecoveryInventory
} from "./classifyV3ProductionRecoveryInventoryTestOnly.js"

/**
 * Test-only, read-only recovery discovery.
 *
 * Reservation and operation source scans occur within a
 * single snapshot transaction. The source scans are bounded.
 *
 * A truncated scan is explicitly marked incomplete.
 * No payment execution, database mutation or retry is allowed.
 */
export async function discoverV3ProductionRecoveryTestOnly({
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

  if (
    !orderCollection ||
    !reservationCollection ||
    !operationCollection
  ) {
    throw new Error("INVENTORY_COLLECTIONS_REQUIRED")
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw new Error("INVALID_INVENTORY_LIMIT")
  }

  const session = connection.getClient().startSession()
  let primaryError = null

  try {
    session.startTransaction({
      readConcern: { level: "snapshot" },
      readPreference: "primary"
    })

    const options = { session }

    const reservationFilter = {
      environment: "production"
    }

    const operationFilter = {
      environment: "production",
      status: {
        $in: [
          "pending",
          "reconciliation_required",
          "completed"
        ]
      }
    }

    // Sequential operations: never run MongoDB commands
    // concurrently on the same transaction session.
    const reservationTotal =
      await reservationCollection.countDocuments(
        reservationFilter, options
      )

    const operationTotal =
      await operationCollection.countDocuments(
        operationFilter, options
      )

    const reservations = await reservationCollection
      .find(reservationFilter, options)
      .sort({ _id: 1 })
      .limit(limit)
      .toArray()

    const operations = await operationCollection
      .find(operationFilter, options)
      .sort({ _id: 1 })
      .limit(limit)
      .toArray()


    // Never classify individual records from independently
    // truncated source scans. A matching record may exist
    // outside one of the two result windows.
    if (
      reservations.length !== reservationTotal ||
      operations.length !== operationTotal
    ) {
      return Object.freeze({
        authoritativeSquareEvidence: false,
        databaseWriteAuthorized: false,
        squareCreationAuthorized: false,
        retryAuthorized: false,
        sourceTotals: Object.freeze({
          reservations: reservationTotal,
          operations: operationTotal
        }),
        coverageComplete: false,
        coverageReason: "INCOMPLETE_SOURCE_COVERAGE",
        limitPerSource: limit,
        returned: 0,
        items: Object.freeze([])
      })
    }

    const entries = new Map()

    for (const reservation of reservations) {
      const key = String(reservation.orderId ?? "").toLowerCase()
      entries.set(key, {
        orderId: reservation.orderId,
        reservation,
        operation: null
      })
    }

    for (const operation of operations) {
      const key = String(operation.orderId ?? "").toLowerCase()
      const existing = entries.get(key)

      if (existing) {
        existing.operation = operation
      } else {
        entries.set(key, {
          orderId: operation.orderId,
          reservation: null,
          operation
        })
      }
    }

    const items = []

    for (const [key, entry] of entries) {
      const validId = /^[0-9a-f]{24}$/.test(key)

      const order = validId
        ? await orderCollection.findOne(
            { _id: entry.orderId },
            options
          )
        : null

      items.push(Object.freeze({
        orderId: validId ? key : null,
        ...classifyV3ProductionRecoveryInventory({
          order,
          reservation: entry.reservation,
          operation: entry.operation
        })
      }))
    }

    const coverageComplete =
      reservations.length === reservationTotal &&
      operations.length === operationTotal

    return Object.freeze({
      authoritativeSquareEvidence: false,
      databaseWriteAuthorized: false,
      squareCreationAuthorized: false,
      retryAuthorized: false,
      sourceTotals: Object.freeze({
        reservations: reservationTotal,
        operations: operationTotal
      }),
      coverageComplete,
      limitPerSource: limit,
      returned: items.length,
      items: Object.freeze(items)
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
      if (!primaryError) primaryError = error
    }

    try {
      await session.endSession()
    } catch (error) {
      if (!primaryError) primaryError = error
    }

    if (primaryError) throw primaryError
  }
}
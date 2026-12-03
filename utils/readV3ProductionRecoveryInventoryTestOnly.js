import {
  classifyV3ProductionRecoveryInventory
} from "./classifyV3ProductionRecoveryInventoryTestOnly.js"

/**
 * TEST ONLY.
 *
 * Reads synthetic/disposable MongoDB collections.
 * Does not query Square, write records, or authorize retries.
 *
 * This is not a consistent multi-collection snapshot and must
 * not be treated as authoritative payment evidence.
 */
export async function readV3ProductionRecoveryInventoryTestOnly({
  orderCollection,
  reservationCollection,
  operationCollection,
  limit = 25,
  session = null
} = {}) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("PRODUCTION_RECOVERY_INVENTORY_DISABLED")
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

  if (
    session !== null &&
    (
      typeof session.inTransaction !== "function" ||
      !session.inTransaction()
    )
  ) {
    throw new Error("ACTIVE_READ_TRANSACTION_REQUIRED")
  }

  const options = session ? { session } : {}

  const filter = {
    environment: "production",
    status: {
      $in: ["reconciliation_required", "completed"]
    }
  }

  // Run reads sequentially: parallel operations on the same
  // MongoDB transaction session are unsupported.
  const total = await operationCollection.countDocuments(
    filter,
    options
  )

  const operations = await operationCollection
    .find(filter, options)
    .sort({ updatedAt: -1, _id: -1 })
    .limit(limit)
    .toArray()

  const items = []

  for (const operation of operations) {
    const orderId = operation.orderId

    const validId =
      orderId != null &&
      /^[a-f0-9]{24}$/i.test(String(orderId))

    let order = null
    let reservation = null

    if (validId) {
      order = await orderCollection.findOne(
        { _id: orderId },
        options
      )

      reservation = await reservationCollection.findOne(
        {
          orderId,
          environment: "production"
        },
        options
      )
    }

    items.push(Object.freeze({
      orderId: validId ? String(orderId) : null,
      ...classifyV3ProductionRecoveryInventory({
        order,
        reservation,
        operation
      })
    }))
  }

  return Object.freeze({
    total,
    returned: items.length,
    limit,
    authoritativeSquareEvidence: false,
    items: Object.freeze(items)
  })
}
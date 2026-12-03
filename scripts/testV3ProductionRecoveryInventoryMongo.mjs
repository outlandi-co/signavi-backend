import assert from "node:assert/strict"
import {
  readV3ProductionRecoveryInventorySnapshotTestOnly
} from "../utils/readV3ProductionRecoveryInventorySnapshotTestOnly.js"
import {
  readV3ProductionRecoveryInventoryTestOnly
} from "../utils/readV3ProductionRecoveryInventoryTestOnly.js"
import {
  createV3SquareSafeCheckoutReference
} from "../utils/smartShippingV3CheckoutReference.js"
import {
  classifyV3ProductionRecoveryInventory as classify
} from "../utils/classifyV3ProductionRecoveryInventoryTestOnly.js"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_INVENTORY_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

const ids = [
  "507f191e810c19729de86501",
  "507f191e810c19729de86502",
  "507f191e810c19729de86503",
  "507f191e810c19729de86504"
]


let mongo

try {
  mongo = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger"
    }
  })

  await mongoose.connect(mongo.getUri())

  const orderCollection =
    mongoose.connection.collection("inventory_test_orders")
  const reservationCollection =
    mongoose.connection.collection("inventory_test_reservations")
  const operationCollection =
    mongoose.connection.collection("inventory_test_operations")

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    const key = `signavi-v3-production-purchase-${id}`

    const recorded = i === 2
    const inconsistent = i === 3
    const squareOrderId =
      i === 0 ? "" : `synthetic-square-order-${i}`

    await orderCollection.insertOne({
      _id: new mongoose.Types.ObjectId(id),
      status: recorded ? "paid" : "payment_required",
      paymentStatus: recorded ? "paid" : "unpaid",
      squareEnvironment: "production",
      squareExpectedAmountCents: 100,
      currency: "USD",
      squareOrderId: recorded ? squareOrderId : "",
      squarePaymentId: recorded
        ? "synthetic-square-payment"
        : ""
    })

    if (!inconsistent) {
      await reservationCollection.insertOne({
        environment: "production",
        orderId: new mongoose.Types.ObjectId(id),
        purchaseKey: key,
        idempotencyKey: key,
        status: "claim_pending"
      })
    }

    await operationCollection.insertOne({
      environment: "production",
      orderId: new mongoose.Types.ObjectId(id),
      idempotencyKey: key,
      checkoutReferenceId:
        createV3SquareSafeCheckoutReference({ orderId: id }),
      amountCents: 100,
      status: recorded
        ? "completed"
        : "reconciliation_required",
      squareOrderId,
      updatedAt: new Date()
    })
  }

  const readAll = async () => ({
    orders: await orderCollection
      .find({})
      .sort({ _id: 1 })
      .toArray(),
    reservations: await reservationCollection
      .find({})
      .sort({ orderId: 1 })
      .toArray(),
    operations: await operationCollection
      .find({})
      .sort({ orderId: 1 })
      .toArray()
  })

  const before = await readAll()

  const result =
    await readV3ProductionRecoveryInventoryTestOnly({
      orderCollection,
      reservationCollection,
      operationCollection
    })

  assert.equal(result.total, 4)
  assert.equal(result.returned, 4)
  assert.equal(result.authoritativeSquareEvidence, false)

  const inventory = result.items

  console.log("PASS: Read-only coordinator loaded production records")

  assert.equal(inventory.length, 4)

  const byId = new Map(
    inventory.map(item => [item.orderId, item])
  )

  assert.equal(
    byId.get(ids[0]).classification,
    "checkout_unresolved"
  )

  assert.equal(
    byId.get(ids[1]).classification,
    "payment_evidence_required"
  )

  assert.equal(
    byId.get(ids[2]).classification,
    "recorded_consistent"
  )

  assert.equal(
    byId.get(ids[3]).classification,
    "inconsistent_records"
  )


  const identityOrder = before.orders.find(
    item => String(item._id) === ids[1]
  )

  const identityReservation = before.reservations.find(
    item => String(item.orderId) === ids[1]
  )

  const identityOperation = before.operations.find(
    item => String(item.orderId) === ids[1]
  )

  const classifyIdentity = (orderChanges, operationChanges) =>
    classify({
      order: { ...identityOrder, ...orderChanges },
      reservation: identityReservation,
      operation: {
        ...identityOperation,
        ...operationChanges
      }
    })

  const mismatchCases = [
    classifyIdentity({ squareExpectedAmountCents: 101 }, {}),
    classifyIdentity({ currency: "EUR" }, {}),
    classifyIdentity({}, {
      checkoutReferenceId: "invalid-reference"
    }),
    classifyIdentity({
      squareOrderId: "conflicting-square-order"
    }, {})
  ]

  for (const result of mismatchCases) {
    assert.equal(result.classification, "inconsistent_records")
    assert.equal(result.customerPaymentConfirmed, false)
    assert.equal(result.databaseWriteAuthorized, false)
    assert.equal(result.squareCreationAuthorized, false)
    assert.equal(result.retryAuthorized, false)
  }

  console.log("PASS: Conflicting payment identity held")
  console.log("PASS: Amount, currency and reference mismatches held")

  for (const item of inventory) {
    assert.equal(item.customerPaymentConfirmed, false)
    assert.equal(item.databaseWriteAuthorized, false)
    assert.equal(item.squareCreationAuthorized, false)
    assert.equal(item.retryAuthorized, false)
  }

  assert.deepEqual(await readAll(), before)

  console.log("PASS: Unresolved checkout classified")
  console.log("PASS: Unverified Square payment classified")
  console.log("PASS: Consistent database payment classified")
  console.log("PASS: Inconsistent records held for review")
  console.log("PASS: All four classifications forbid writes and retries")
  console.log("PASS: Inventory preserves all database records")

  const limited =
    await readV3ProductionRecoveryInventoryTestOnly({
      orderCollection,
      reservationCollection,
      operationCollection,
      limit: 2
    })

  assert.equal(limited.total, 4)
  assert.equal(limited.returned, 2)
  assert.equal(limited.items.length, 2)
  assert.equal(limited.authoritativeSquareEvidence, false)

  console.log("PASS: Inventory respects result limit")

  for (const invalidLimit of [0, -1, 101, "25", NaN]) {
    await assert.rejects(
      readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection,
        limit: invalidLimit
      }),
      /INVALID_INVENTORY_LIMIT/
    )
  }

  console.log("PASS: Invalid inventory limits rejected")

  const sandboxId =
    new mongoose.Types.ObjectId("507f191e810c19729de86505")

  await operationCollection.insertOne({
    orderId: sandboxId,
    environment: "sandbox",
    status: "reconciliation_required",
    updatedAt: new Date("2099-01-01T00:00:00Z")
  })

  try {
    const sandboxCheck =
      await readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection
      })

    assert.equal(sandboxCheck.total, 4)
    assert.equal(sandboxCheck.returned, 4)

    assert.equal(
      sandboxCheck.items.some(
        item => item.orderId === String(sandboxId)
      ),
      false
    )
  } finally {
    await operationCollection.deleteOne({
      orderId: sandboxId
    })
  }

  console.log("PASS: Sandbox operations excluded")

  await assert.rejects(
    readV3ProductionRecoveryInventoryTestOnly({
      orderCollection,
      reservationCollection,
      operationCollection: {
        countDocuments: async () => {
          throw new Error("SYNTHETIC_DATABASE_READ_FAILED")
        },
        find: (...args) => operationCollection.find(...args)
      }
    }),
    /SYNTHETIC_DATABASE_READ_FAILED/
  )

  console.log("PASS: Database read failure propagates")

  const previousEnvironment = process.env.NODE_ENV

  try {
    process.env.NODE_ENV = "production"

    await assert.rejects(
      readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection
      }),
      /PRODUCTION_RECOVERY_INVENTORY_DISABLED/
    )
  } finally {
    process.env.NODE_ENV = previousEnvironment
  }

  console.log("PASS: Coordinator rejects production execution")

  assert.deepEqual(await readAll(), before)

  console.log("PASS: Extended tests leave fixtures unchanged")


  // Snapshot reads use the same isolated MongoDB replica set.
  const snapshotSession =
    await mongoose.connection.getClient().startSession()

  try {
    await assert.rejects(
      readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection,
        session: snapshotSession
      }),
      /ACTIVE_READ_TRANSACTION_REQUIRED/
    )

    console.log("PASS: Inactive snapshot session rejected")

    snapshotSession.startTransaction({
      readConcern: { level: "snapshot" }
    })

    const snapshot =
      await readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection,
        session: snapshotSession
      })

    assert.equal(snapshot.total, 4)
    assert.equal(snapshot.returned, 4)
    assert.equal(snapshot.authoritativeSquareEvidence, false)

    const snapshotById = new Map(
      snapshot.items.map(item => [item.orderId, item])
    )

    assert.equal(
      snapshotById.get(ids[0]).classification,
      "checkout_unresolved"
    )
    assert.equal(
      snapshotById.get(ids[1]).classification,
      "payment_evidence_required"
    )
    assert.equal(
      snapshotById.get(ids[2]).classification,
      "recorded_consistent"
    )
    assert.equal(
      snapshotById.get(ids[3]).classification,
      "inconsistent_records"
    )

    console.log("PASS: Snapshot transaction reads all three collections")
  } finally {
    if (snapshotSession.inTransaction()) {
      await snapshotSession.abortTransaction()
    }
    await snapshotSession.endSession()
  }

  assert.deepEqual(await readAll(), before)
  console.log("PASS: Snapshot inventory performs no writes")

  // Begin an isolated snapshot before a separate database write.
  // No transaction sharing or simultaneous session operations.
  const concurrentSession =
    mongoose.connection.getClient().startSession()

  const concurrentOrderId =
    new mongoose.Types.ObjectId(ids[1])

  let originalPaymentStatusChanged = false

  try {
    concurrentSession.startTransaction({
      readConcern: { level: "snapshot" }
    })

    const firstSnapshot =
      await readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection,
        session: concurrentSession
      })

    const firstRecord = firstSnapshot.items.find(
      item => item.orderId === ids[1]
    )

    assert.equal(
      firstRecord.classification,
      "payment_evidence_required"
    )

    // This write intentionally happens OUTSIDE the snapshot,
    // against disposable MongoDB data only.
    const changed = await orderCollection.updateOne(
      {
        _id: concurrentOrderId,
        paymentStatus: "unpaid"
      },
      {
        $set: { paymentStatus: "paid" }
      }
    )

    assert.equal(changed.modifiedCount, 1)
    originalPaymentStatusChanged = true

    const liveOrder =
      await orderCollection.findOne({
        _id: concurrentOrderId
      })

    assert.equal(liveOrder.paymentStatus, "paid")

    const liveInventory =
      await readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection
      })

    assert.equal(
      liveInventory.items.find(
        item => item.orderId === ids[1]
      ).classification,
      "inconsistent_records"
    )

    console.log("PASS: Live inventory sees changed order state")

    // The original transaction must retain its earlier view.
    const secondSnapshot =
      await readV3ProductionRecoveryInventoryTestOnly({
        orderCollection,
        reservationCollection,
        operationCollection,
        session: concurrentSession
      })

    assert.equal(
      secondSnapshot.items.find(
        item => item.orderId === ids[1]
      ).classification,
      "payment_evidence_required"
    )

    console.log("PASS: Snapshot survives concurrent order update")
  } finally {
    try {
      if (concurrentSession.inTransaction()) {
        await concurrentSession.abortTransaction()
      }
    } finally {
      await concurrentSession.endSession()

      if (originalPaymentStatusChanged) {
        const restored = await orderCollection.updateOne(
          {
            _id: concurrentOrderId,
            paymentStatus: "paid"
          },
          {
            $set: { paymentStatus: "unpaid" }
          }
        )

        assert.equal(restored.modifiedCount, 1)
      }
    }
  }

  assert.deepEqual(await readAll(), before)

  console.log("PASS: Concurrent snapshot test restored fixtures")




  const ownedSnapshot =
    await readV3ProductionRecoveryInventorySnapshotTestOnly({
      connection: mongoose.connection,
      orderCollection,
      reservationCollection,
      operationCollection
    })

  assert.equal(ownedSnapshot.total, 4)
  assert.equal(ownedSnapshot.returned, 4)
  assert.equal(ownedSnapshot.authoritativeSquareEvidence, false)

  const ownedById = new Map(
    ownedSnapshot.items.map(item => [item.orderId, item])
  )

  assert.equal(
    ownedById.get(ids[0]).classification,
    "checkout_unresolved"
  )
  assert.equal(
    ownedById.get(ids[1]).classification,
    "payment_evidence_required"
  )
  assert.equal(
    ownedById.get(ids[2]).classification,
    "recorded_consistent"
  )
  assert.equal(
    ownedById.get(ids[3]).classification,
    "inconsistent_records"
  )

  console.log("PASS: Wrapper owns snapshot transaction")

  await assert.rejects(
    readV3ProductionRecoveryInventorySnapshotTestOnly({
      connection: mongoose.connection,
      orderCollection,
      reservationCollection,
      operationCollection: {
        countDocuments: async () => {
          throw new Error("SYNTHETIC_SNAPSHOT_READ_FAILED")
        }
      }
    }),
    /SYNTHETIC_SNAPSHOT_READ_FAILED/
  )

  console.log("PASS: Snapshot read failure propagates")

  const wrapperEnvironment = process.env.NODE_ENV

  try {
    process.env.NODE_ENV = "production"

    await assert.rejects(
      readV3ProductionRecoveryInventorySnapshotTestOnly({
        connection: mongoose.connection,
        orderCollection,
        reservationCollection,
        operationCollection
      }),
      /PRODUCTION_RECOVERY_INVENTORY_DISABLED/
    )
  } finally {
    process.env.NODE_ENV = wrapperEnvironment
  }

  console.log("PASS: Snapshot wrapper refuses production execution")

  assert.deepEqual(await readAll(), before)
  console.log("PASS: Owned snapshot preserves database records")


  // These cases use the actual isolated MongoDB fixture
  // shapes, without modifying their persisted documents.
  const pendingOrder = before.orders.find(
    item => String(item._id) === ids[1]
  )

  const pendingReservation = before.reservations.find(
    item => String(item.orderId) === ids[1]
  )

  const pendingOperation = before.operations.find(
    item => String(item.orderId) === ids[1]
  )

  const initialReservation = {
    ...pendingReservation,
    status: "reserved",
    attemptClaimedAt: null
  }

  const initialOperation = {
    ...pendingOperation,
    status: "pending",
    checkoutReferenceId: "",
    squareOrderId: "",
    squarePaymentLinkId: "",
    paymentUrl: "",
    squareCreationAttemptClaimedAt: null
  }

  const classifyPending = (reservation, operation, order = pendingOrder) =>
    classify({ order, reservation, operation })

  const initial = classifyPending(
    initialReservation,
    initialOperation
  )

  assert.equal(
    initial.classification,
    "initial_checkout_pending"
  )
  assert.equal(
    initial.reason,
    "INITIAL_CHECKOUT_NOT_CLAIMED"
  )

  console.log("PASS: Fresh unclaimed checkout is not an error")

  const claimedReservation = {
    ...pendingReservation,
    status: "claim_pending",
    attemptClaimedAt: new Date("2026-12-03T00:00:00Z")
  }

  const claimedOperation = {
    ...initialOperation,
    checkoutReferenceId:
      createV3SquareSafeCheckoutReference({ orderId: ids[1] }),
    squareCreationAttemptClaimedAt:
      new Date("2026-12-03T00:00:00Z")
  }

  const uncertain = classifyPending(
    claimedReservation,
    claimedOperation
  )

  assert.equal(
    uncertain.classification,
    "checkout_attempt_uncertain"
  )

  console.log("PASS: Claimed pending checkout remains uncertain")

  const linked = classifyPending(
    claimedReservation,
    {
      ...claimedOperation,
      squareOrderId: "synthetic-linked-square-order"
    }
  )

  assert.equal(
    linked.classification,
    "payment_evidence_required"
  )

  console.log("PASS: Linked Square order requires payment evidence")

  const partialClaim = classifyPending(
    initialReservation,
    claimedOperation
  )

  assert.equal(
    partialClaim.classification,
    "inconsistent_records"
  )

  const invalidInitialAmount = classifyPending(
    initialReservation,
    {
      ...initialOperation,
      amountCents: 101
    }
  )

  assert.equal(
    invalidInitialAmount.classification,
    "inconsistent_records"
  )

  const missingOperation = classifyPending(
    initialReservation,
    null
  )

  assert.equal(
    missingOperation.classification,
    "inconsistent_records"
  )

  console.log("PASS: Partial claims and missing records held")

  for (const result of [
    initial,
    uncertain,
    linked,
    partialClaim,
    invalidInitialAmount,
    missingOperation
  ]) {
    assert.equal(result.customerPaymentConfirmed, false)
    assert.equal(result.squareCreationAuthorized, false)
    assert.equal(result.retryAuthorized, false)
    assert.equal(result.databaseWriteAuthorized, false)
  }

  console.log("PASS: New states never authorize payment actions")

  console.log("PRODUCTION V3 RECOVERY INVENTORY TEST: PASSED")
  console.log("DATABASE: ISOLATED REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}
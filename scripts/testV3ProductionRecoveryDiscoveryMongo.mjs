import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"
import {
  discoverV3ProductionRecoveryTestOnly
} from "../utils/discoverV3ProductionRecoveryTestOnly.js"
import {
  createV3SquareSafeCheckoutReference
} from "../utils/smartShippingV3CheckoutReference.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_DISCOVERY_TEST_FORBIDDEN")
}
process.env.NODE_ENV = "test"

const ids = [
  "507f191e810c19729de86601",
  "507f191e810c19729de86602",
  "507f191e810c19729de86603",
  "507f191e810c19729de86604"
]

let mongo

try {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" }
  })

  await mongoose.connect(mongo.getUri())

  const connection = mongoose.connection
  const orderCollection =
    connection.collection("discovery_test_orders")
  const reservationCollection =
    connection.collection("discovery_test_reservations")
  const operationCollection =
    connection.collection("discovery_test_operations")

  const objectId = id => new mongoose.Types.ObjectId(id)

  async function insertOrder(id) {
    await orderCollection.insertOne({
      _id: objectId(id),
      status: "payment_required",
      paymentStatus: "unpaid",
      squareEnvironment: "production",
      squareExpectedAmountCents: 100,
      currency: "USD",
      squareOrderId: "",
      squarePaymentId: ""
    })
  }

  async function insertReservation(id, claimed = false) {
    const key = `signavi-v3-production-purchase-${id}`

    await reservationCollection.insertOne({
      environment: "production",
      orderId: objectId(id),
      purchaseKey: key,
      idempotencyKey: key,
      status: claimed ? "claim_pending" : "reserved",
      attemptClaimedAt: claimed
        ? new Date("2026-12-03T00:00:00Z")
        : null
    })
  }

  async function insertOperation(id, claimed = false) {
    const key = `signavi-v3-production-purchase-${id}`

    await operationCollection.insertOne({
      environment: "production",
      orderId: objectId(id),
      idempotencyKey: key,
      amountCents: 100,
      status: "pending",
      checkoutReferenceId: claimed
        ? createV3SquareSafeCheckoutReference({ orderId: id })
        : "",
      squareCreationAttemptClaimedAt: claimed
        ? new Date("2026-12-03T00:00:00Z")
        : null,
      squareOrderId: "",
      squarePaymentLinkId: "",
      paymentUrl: ""
    })
  }

  // 1: Valid initial checkout.
  await insertOrder(ids[0])
  await insertReservation(ids[0])
  await insertOperation(ids[0])

  // 2: Reservation exists, operation missing.
  await insertOrder(ids[1])
  await insertReservation(ids[1])

  // 3: Operation exists, reservation missing.
  await insertOrder(ids[2])
  await insertOperation(ids[2])

  // 4: Claimed checkout, outcome uncertain.
  await insertOrder(ids[3])
  await insertReservation(ids[3], true)
  await insertOperation(ids[3], true)

  // A sandbox operation must not appear in this inventory.
  const sandboxId = objectId(
    "507f191e810c19729de86605"
  )

  await operationCollection.insertOne({
    environment: "sandbox",
    orderId: sandboxId,
    status: "pending"
  })

  const capture = async () => ({
    orders: await orderCollection.find({}).sort({ _id: 1 }).toArray(),
    reservations: await reservationCollection
      .find({}).sort({ _id: 1 }).toArray(),
    operations: await operationCollection
      .find({}).sort({ _id: 1 }).toArray()
  })

  const before = await capture()

  const args = {
    connection,
    orderCollection,
    reservationCollection,
    operationCollection
  }

  const inventory =
    await discoverV3ProductionRecoveryTestOnly(args)

  assert.deepEqual(inventory.sourceTotals, {
    reservations: 3,
    operations: 3
  })

  assert.equal(inventory.coverageComplete, true)
  assert.equal(inventory.returned, 4)
  assert.equal(inventory.authoritativeSquareEvidence, false)

  const byId = new Map(
    inventory.items.map(item => [item.orderId, item])
  )

  assert.equal(
    byId.get(ids[0]).classification,
    "initial_checkout_pending"
  )
  console.log("PASS: Initial pending checkout discovered")

  assert.equal(
    byId.get(ids[1]).classification,
    "inconsistent_records"
  )
  assert.equal(
    byId.get(ids[1]).reason,
    "RECORD_MISSING"
  )
  console.log("PASS: Missing PaymentOperation discovered")

  assert.equal(
    byId.get(ids[2]).classification,
    "inconsistent_records"
  )
  console.log("PASS: Missing Reservation discovered")

  assert.equal(
    byId.get(ids[3]).classification,
    "checkout_attempt_uncertain"
  )
  console.log("PASS: Claimed pending operation discovered")

  assert.equal(
    byId.has(String(sandboxId)),
    false
  )
  console.log("PASS: Sandbox operation excluded")

  const limited =
    await discoverV3ProductionRecoveryTestOnly({
      ...args,
      limit: 1
    })

  assert.equal(limited.coverageComplete, false)
  assert.equal(limited.limitPerSource, 1)
  assert.equal(limited.sourceTotals.reservations, 3)
  assert.equal(limited.sourceTotals.operations, 3)
  console.log("PASS: Truncated discovery marked incomplete")

  assert.equal(limited.returned, 0)
  assert.deepEqual(limited.items, [])
  assert.equal(
    limited.coverageReason,
    "INCOMPLETE_SOURCE_COVERAGE"
  )

  console.log("PASS: Incomplete scan suppresses case classifications")

  const limitedTwo =
    await discoverV3ProductionRecoveryTestOnly({
      ...args,
      limit: 2
    })

  assert.equal(limitedTwo.coverageComplete, false)
  assert.equal(limitedTwo.returned, 0)
  assert.deepEqual(limitedTwo.items, [])

  console.log("PASS: Different scan limits fail closed")



  for (const item of inventory.items) {
    assert.equal(item.customerPaymentConfirmed, false)
    assert.equal(item.databaseWriteAuthorized, false)
    assert.equal(item.squareCreationAuthorized, false)
    assert.equal(item.retryAuthorized, false)
  }

  assert.deepEqual(await capture(), before)
  console.log("PASS: Read-only discovery preserves records")

  const priorEnvironment = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = "production"
    await assert.rejects(
      discoverV3ProductionRecoveryTestOnly(args),
      /PRODUCTION_RECOVERY_INVENTORY_DISABLED/
    )
  } finally {
    process.env.NODE_ENV = priorEnvironment
  }


  // Operation exists but the corresponding Order does not.
  // This fixture is created only inside disposable MongoDB.
  const missingOrderId = "507f191e810c19729de86606"
  const missingOrderKey =
    `signavi-v3-production-purchase-${missingOrderId}`

  await operationCollection.insertOne({
    environment: "production",
    orderId: objectId(missingOrderId),
    idempotencyKey: missingOrderKey,
    amountCents: 100,
    status: "pending",
    checkoutReferenceId: "",
    squareCreationAttemptClaimedAt: null,
    squareOrderId: ""
  })

  try {
    const missingOrderInventory =
      await discoverV3ProductionRecoveryTestOnly(args)

    const item = missingOrderInventory.items.find(
      entry => entry.orderId === missingOrderId
    )

    assert.ok(item)
    assert.equal(item.classification, "inconsistent_records")
    assert.equal(item.reason, "RECORD_MISSING")
    assert.equal(item.customerPaymentConfirmed, false)
    assert.equal(item.databaseWriteAuthorized, false)
    assert.equal(item.retryAuthorized, false)

    console.log("PASS: Missing Order discovered")
  } finally {
    await operationCollection.deleteOne({
      orderId: objectId(missingOrderId),
      environment: "production"
    })
  }

  // Reject malformed inventory bounds before starting a read.
  for (const invalidLimit of [0, -1, 101, "25", NaN]) {
    await assert.rejects(
      discoverV3ProductionRecoveryTestOnly({
        ...args,
        limit: invalidLimit
      }),
      /INVALID_INVENTORY_LIMIT/
    )
  }

  console.log("PASS: Invalid discovery limits rejected")

  // A failed source scan must reject rather than returning
  // a misleading partial success.
  await assert.rejects(
    discoverV3ProductionRecoveryTestOnly({
      ...args,
      reservationCollection: {
        countDocuments: async () => {
          throw new Error("SYNTHETIC_DISCOVERY_READ_FAILURE")
        }
      }
    }),
    /SYNTHETIC_DISCOVERY_READ_FAILURE/
  )

  console.log("PASS: Discovery read failure propagates")

  // Verify that the transaction/session cleanup after the
  // injected error does not prevent a subsequent clean read.
  const recoveredInventory =
    await discoverV3ProductionRecoveryTestOnly(args)

  assert.equal(recoveredInventory.coverageComplete, true)
  assert.equal(recoveredInventory.returned, 4)

  console.log("PASS: Discovery works after read failure")

  assert.deepEqual(await capture(), before)

  console.log("PASS: Missing-record tests restore all fixtures")

  console.log("PASS: Production execution rejected")
  console.log("PRODUCTION V3 RECOVERY DISCOVERY: PASSED")
  console.log("DATABASE: ISOLATED REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}
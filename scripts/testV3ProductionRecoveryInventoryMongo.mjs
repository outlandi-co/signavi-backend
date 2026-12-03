import assert from "node:assert/strict"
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

  const operations = await operationCollection.find({
    environment: "production",
    status: {
      $in: ["reconciliation_required", "completed"]
    }
  }).toArray()

  const inventory = []

  for (const operation of operations) {
    const orderId = operation.orderId

    const [order, reservation] = await Promise.all([
      orderCollection.findOne({ _id: orderId }),
      reservationCollection.findOne({
        orderId,
        environment: "production"
      })
    ])

    inventory.push({
      orderId: String(orderId),
      ...classify({ order, reservation, operation })
    })
  }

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
  console.log("PRODUCTION V3 RECOVERY INVENTORY TEST: PASSED")
  console.log("DATABASE: ISOLATED REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}
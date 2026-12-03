import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryReplSet } from "mongodb-memory-server"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_INDEX_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

if (mongoose.connection.readyState !== 0) {
  throw new Error("EXISTING_MONGODB_CONNECTION_FORBIDDEN")
}

let replica = null

const expected = {
  environment: 1,
  status: 1,
  updatedAt: -1,
  _id: -1
}

try {
  const { default: Operation } = await import(
    "../models/SmartShippingV3PaymentOperation.js"
  )

  const declared = Operation.schema.indexes()

  assert.ok(
    declared.some(([keys]) =>
      JSON.stringify(keys) === JSON.stringify(expected)
    )
  )

  assert.ok(
    declared.some(([keys]) =>
      JSON.stringify(keys) === JSON.stringify({
        status: 1,
        updatedAt: 1
      })
    )
  )

  console.log("PASS: Compound index declared")
  console.log("PASS: Existing index preserved")

  replica = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger"
    }
  })

  const uri = replica.getUri()

  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(uri)) {
    throw new Error("NON_LOCAL_DATABASE_FORBIDDEN")
  }

  await mongoose.connect(uri, {
    dbName: "signavi_v3_monitor_index_test",
    serverSelectionTimeoutMS: 10000,
    autoIndex: false
  })

  await Operation.createCollection()
  await Operation.createIndexes()

  const indexes = await Operation.collection.indexes()

  assert.ok(
    indexes.some(index =>
      JSON.stringify(index.key) === JSON.stringify(expected)
    )
  )

  console.log("PASS: Compound index created in disposable MongoDB")

  assert.ok(
    indexes.some(index =>
      JSON.stringify(index.key) === JSON.stringify({
        status: 1,
        updatedAt: 1
      })
    )
  )

  console.log("PASS: Previous MongoDB index remains available")
  console.log("V3 PRODUCTION MONITOR INDEX: PASSED")
  console.log("DATABASE: DISPOSABLE LOCAL REPLICA SET")
  console.log("SQUARE: NO SDK OR LIVE REQUESTS")
} finally {
  await mongoose.disconnect()

  if (replica) {
    await replica.stop()
  }
}
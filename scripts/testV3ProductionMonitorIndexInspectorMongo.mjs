import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { MongoClient } from "mongodb"
import { MongoMemoryReplSet } from "mongodb-memory-server"

const DATABASE = "signavi_v3_index_inspection_test"

const COLLECTION =
  "smart_shipping_v3_payment_operations"

const EXPECTED_INDEX = {
  environment: 1,
  status: 1,
  updatedAt: -1,
  _id: -1
}

const INSPECTOR =
  "scripts/inspectV3ProductionMonitorIndexReadOnly.mjs"

function runInspector(uri, options = {}) {
  const env = {
    ...process.env,
    V3_INDEX_INSPECTION_APPROVED:
      options.approved === false ? "" : "YES",
    V3_INDEX_READONLY_URI: uri,
    V3_INDEX_TARGET_DATABASE:
      options.database ?? DATABASE
  }

  const result = spawnSync(
    process.execPath,
    [INSPECTOR],
    {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      timeout: 15000
    }
  )

  if (result.error) {
    throw result.error
  }

  return {
    status: result.status,
    output: result.stdout + result.stderr
  }
}

let replica
let client

try {
  replica = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger"
    }
  })

  const uri = replica.getUri(DATABASE)

  assert.match(
    uri,
    /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//
  )

  client = new MongoClient(uri, {
    maxPoolSize: 1,
    serverSelectionTimeoutMS: 10000
  })

  await client.connect()

  const db = client.db(DATABASE)

  await db.createCollection(COLLECTION)

  const collection = db.collection(COLLECTION)

  console.log("PASS: Disposable local MongoDB created")

  const unauthorized = runInspector(uri, {
    approved: false
  })

  assert.equal(unauthorized.status, 1)
  assert.match(
    unauthorized.output,
    /EXPLICIT_INSPECTION_APPROVAL_REQUIRED/
  )

  console.log("PASS: Missing approval rejected")

  const beforeMissing = await collection.listIndexes().toArray()

  const missing = runInspector(uri)

  assert.equal(missing.status, 2, missing.output)
  assert.match(
    missing.output,
    /RESULT: REQUIRED INDEX MISSING/
  )

  const afterMissing = await collection.listIndexes().toArray()

  assert.deepEqual(afterMissing, beforeMissing)

  console.log("PASS: Missing index correctly reported")
  console.log("PASS: Inspector created no index")

  await collection.createIndex(EXPECTED_INDEX)

  const beforePresent = await collection.listIndexes().toArray()

  const present = runInspector(uri)

  assert.equal(present.status, 0, present.output)
  assert.match(
    present.output,
    /RESULT: REQUIRED INDEX PRESENT/
  )

  const afterPresent = await collection.listIndexes().toArray()

  assert.deepEqual(afterPresent, beforePresent)

  console.log("PASS: Existing index correctly reported")
  console.log("PASS: Inspector left indexes unchanged")

  const mismatch = runInspector(uri, {
    database: "wrong_database"
  })

  assert.equal(mismatch.status, 1)
  assert.match(
    mismatch.output,
    /DATABASE_TARGET_MISMATCH/
  )

  console.log("PASS: Database mismatch rejected")

  console.log(
    "V3 PRODUCTION INDEX INSPECTOR MONGODB: PASSED"
  )
  console.log("DATABASE: DISPOSABLE LOCAL REPLICA SET")
  console.log("PRODUCTION CONNECTIONS: NONE")
  console.log("SQUARE REQUESTS: NONE")
} finally {
  if (client) {
    await client.close()
  }

  if (replica) {
    await replica.stop()
  }
}
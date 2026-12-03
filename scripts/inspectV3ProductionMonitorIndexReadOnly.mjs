import assert from "node:assert/strict"
import { MongoClient } from "mongodb"

const EXPECTED_COLLECTION =
  "smart_shipping_v3_payment_operations"

const EXPECTED_INDEX = {
  environment: 1,
  status: 1,
  updatedAt: -1,
  _id: -1
}

async function main() {
  if (process.env.V3_INDEX_INSPECTION_APPROVED !== "YES") {
    throw new Error("EXPLICIT_INSPECTION_APPROVAL_REQUIRED")
  }

  const uri = process.env.V3_INDEX_READONLY_URI
  const databaseName = process.env.V3_INDEX_TARGET_DATABASE

  if (!uri || !databaseName) {
    throw new Error("READONLY_CONNECTION_CONFIGURATION_REQUIRED")
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(databaseName)) {
    throw new Error("INVALID_TARGET_DATABASE")
  }

  const parsed = new URL(uri)

  if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol)) {
    throw new Error("INVALID_MONGODB_URI")
  }

  const uriDatabase = decodeURIComponent(
    parsed.pathname.replace(/^\//, "")
  )

  if (uriDatabase !== databaseName) {
    throw new Error("DATABASE_TARGET_MISMATCH")
  }

  console.log("=== V3 PRODUCTION MONITOR INDEX ===")
  console.log("Target database:", databaseName)
  console.log("Target collection:", EXPECTED_COLLECTION)
  console.log("Operation: LIST INDEXES ONLY")

  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 1,
    monitorCommands: false
  })

  try {
    await client.connect()

    const db = client.db(databaseName)

    const collections = await db
      .listCollections(
        { name: EXPECTED_COLLECTION },
        { nameOnly: true }
      )
      .toArray()

    if (collections.length !== 1) {
      throw new Error("EXPECTED_COLLECTION_NOT_FOUND")
    }

    const indexes = await db
      .collection(EXPECTED_COLLECTION)
      .listIndexes()
      .toArray()

    const found = indexes.find(index =>
      JSON.stringify(index.key) ===
      JSON.stringify(EXPECTED_INDEX)
    )

    console.log("Existing index count:", indexes.length)

    if (!found) {
      console.log("RESULT: REQUIRED INDEX MISSING")
      process.exitCode = 2
      return
    }

    assert.deepEqual(found.key, EXPECTED_INDEX)

    console.log("RESULT: REQUIRED INDEX PRESENT")
    console.log("Index name:", found.name)
    console.log("PASS: Index metadata verified")
  } finally {
    await client.close()
  }
}

main().catch(error => {
  console.error("INSPECTION BLOCKED:", error.message)
  process.exitCode = 1
})
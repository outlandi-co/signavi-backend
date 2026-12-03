import assert from "node:assert/strict"
import { ObjectId } from "mongodb"
import {
  buildV3ProductionMonitorPage as build,
  encodeV3ProductionMonitorCursor as encode,
  parseV3ProductionMonitorPageQuery as parse
} from "../utils/v3ProductionMonitorCursor.js"

const first = parse({})

assert.deepEqual(first.filter, {
  environment: "production",
  status: "reconciliation_required"
})
assert.deepEqual(first.sort, {
  updatedAt: -1,
  _id: -1
})
assert.equal(first.pageSize, 25)
assert.equal(first.fetchLimit, 26)

console.log("PASS: Production-only first page bounded")

const record = {
  updatedAt: new Date("2026-12-03T00:00:00.000Z"),
  _id: new ObjectId("507f191e810c19729de86622")
}

const cursor = encode(record)
const second = parse({ cursor, pageSize: "5" })

assert.equal(second.pageSize, 5)
assert.equal(second.fetchLimit, 6)

assert.deepEqual(second.filter, {
  environment: "production",
  status: "reconciliation_required",
  $or: [
    {
      updatedAt: {
        $lt: record.updatedAt
      }
    },
    {
      updatedAt: record.updatedAt,
      _id: { $lt: record._id }
    }
  ]
})

console.log("PASS: Deterministic cursor boundary")

assert.equal(encode(record), cursor)
assert.deepEqual(
  build({ cursor, pageSize: 5 }),
  second
)

console.log("PASS: Cursor serialization stable")

for (const bad of [
  "",
  "invalid",
  "!",
  99,
  {},
  "a".repeat(257),
  Buffer.from(JSON.stringify({
    v: 2,
    updatedAt: record.updatedAt.toISOString(),
    _id: record._id.toHexString()
  })).toString("base64url")
]) {
  assert.throws(
    () => parse({ cursor: bad }),
    /INVALID_V3_MONITOR_CURSOR/
  )
}

console.log("PASS: Invalid cursors rejected")

for (const bad of [
  "0", "26", "1.5", "01", "-1", 25, []
]) {
  assert.throws(
    () => parse({ pageSize: bad }),
    /INVALID_V3_MONITOR_PAGE_SIZE/
  )
}

console.log("PASS: Invalid HTTP page sizes rejected")

for (const bad of [
  null,
  [],
  { environment: "sandbox" },
  { status: "completed" },
  { limit: "100000" }
]) {
  assert.throws(
    () => parse(bad),
    /INVALID_V3_MONITOR_QUERY/
  )
}

console.log("PASS: Unsupported query parameters rejected")

assert.throws(
  () => build({ pageSize: 100 }),
  /INVALID_V3_MONITOR_PAGE_SIZE/
)

console.log("PASS: Database fetch limit cannot expand")

console.log("V3 PRODUCTION MONITOR CURSOR CONTRACT: PASSED")
console.log("PAYMENT ACTIONS: NONE")
console.log("DATABASE CONNECTIONS: NONE")
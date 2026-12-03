import assert from "node:assert/strict"
import { ObjectId } from "mongodb"
import {
  buildV3MonitorPageTestOnly as build,
  encodeV3MonitorCursorTestOnly as encode
} from "../utils/buildV3MonitorCursorTestOnly.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("PRODUCTION_CURSOR_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

const first = build()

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

console.log("PASS: First page is bounded and production-only")

const position = {
  updatedAt: new Date("2026-12-03T00:00:00.000Z"),
  _id: new ObjectId("507f191e810c19729de86622")
}

const cursor = encode(position)
const next = build({ cursor, pageSize: 5 })

assert.equal(next.fetchLimit, 6)
assert.equal(next.pageSize, 5)
assert.deepEqual(next.sort, first.sort)
assert.equal(next.filter.environment, "production")
assert.equal(next.filter.status, "reconciliation_required")

assert.deepEqual(next.filter.$or, [
  {
    updatedAt: {
      $lt: position.updatedAt
    }
  },
  {
    updatedAt: position.updatedAt,
    _id: { $lt: position._id }
  }
])

console.log("PASS: Cursor enforces deterministic descending boundary")

assert.equal(
  encode(position),
  cursor
)

console.log("PASS: Cursor encoding is deterministic")

for (const bad of [
  "",
  "not-a-valid-cursor",
  17,
  {},
  "!",
  "a".repeat(257),
  Buffer.from(JSON.stringify({
    v: 2,
    updatedAt: position.updatedAt.toISOString(),
    _id: position._id.toHexString()
  })).toString("base64url"),
  Buffer.from(JSON.stringify({
    v: 1,
    updatedAt: "invalid-date",
    _id: position._id.toHexString()
  })).toString("base64url"),
  Buffer.from(JSON.stringify({
    v: 1,
    updatedAt: position.updatedAt.toISOString(),
    _id: position._id.toHexString(),
    secret: "unwanted"
  })).toString("base64url")
]) {
  assert.throws(
    () => build({ cursor: bad }),
    /INVALID_V3_MONITOR_CURSOR/
  )
}

console.log("PASS: Malformed cursors rejected")

for (const pageSize of [0, -1, 26, 1.5, "25"]) {
  assert.throws(
    () => build({ pageSize }),
    /INVALID_V3_MONITOR_PAGE_SIZE/
  )
}

console.log("PASS: Invalid page sizes rejected")

const oldEnvironment = process.env.NODE_ENV

try {
  process.env.NODE_ENV = "production"

  assert.throws(
    () => build(),
    /V3_MONITOR_CURSOR_TEST_ONLY/
  )
  assert.throws(
    () => encode(position),
    /V3_MONITOR_CURSOR_TEST_ONLY/
  )
} finally {
  process.env.NODE_ENV = oldEnvironment
}

console.log("PASS: Production execution forbidden")
console.log("V3 MONITOR CURSOR CONTRACT: PASSED")
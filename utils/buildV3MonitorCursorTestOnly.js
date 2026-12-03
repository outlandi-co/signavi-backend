import { ObjectId } from "mongodb"

const baseFilter = Object.freeze({
  environment: "production",
  status: "reconciliation_required"
})

function testOnly() {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("V3_MONITOR_CURSOR_TEST_ONLY")
  }
}

function invalidCursor() {
  throw new Error("INVALID_V3_MONITOR_CURSOR")
}

function parsePosition(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !==
      "_id,updatedAt,v" ||
    value.v !== 1 ||
    typeof value.updatedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
      value.updatedAt
    ) ||
    typeof value._id !== "string" ||
    !/^[a-f0-9]{24}$/.test(value._id)
  ) {
    invalidCursor()
  }

  const date = new Date(value.updatedAt)

  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString() !== value.updatedAt
  ) {
    invalidCursor()
  }

  return {
    updatedAt: date,
    _id: new ObjectId(value._id)
  }
}

export function encodeV3MonitorCursorTestOnly(record) {
  testOnly()

  const position = parsePosition({
    v: 1,
    updatedAt: record?.updatedAt instanceof Date
      ? record.updatedAt.toISOString()
      : "",
    _id: record?._id?.toString()
  })

  return Buffer.from(JSON.stringify({
    v: 1,
    updatedAt: position.updatedAt.toISOString(),
    _id: position._id.toHexString()
  })).toString("base64url")
}

export function buildV3MonitorPageTestOnly({
  cursor = null,
  pageSize = 25
} = {}) {
  testOnly()

  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 25
  ) {
    throw new Error("INVALID_V3_MONITOR_PAGE_SIZE")
  }

  if (cursor === null) {
    return {
      filter: { ...baseFilter },
      sort: { updatedAt: -1, _id: -1 },
      fetchLimit: pageSize + 1,
      pageSize
    }
  }

  if (
    typeof cursor !== "string" ||
    cursor.length < 1 ||
    cursor.length > 256 ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    invalidCursor()
  }

  let decoded

  try {
    const bytes = Buffer.from(cursor, "base64url")

    if (bytes.toString("base64url") !== cursor) {
      invalidCursor()
    }

    decoded = JSON.parse(bytes.toString("utf8"))
  } catch {
    invalidCursor()
  }

  const position = parsePosition(decoded)

  return {
    filter: {
      ...baseFilter,
      $or: [
        { updatedAt: { $lt: position.updatedAt } },
        {
          updatedAt: position.updatedAt,
          _id: { $lt: position._id }
        }
      ]
    },
    sort: { updatedAt: -1, _id: -1 },
    fetchLimit: pageSize + 1,
    pageSize
  }
}
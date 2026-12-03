import { ObjectId } from "mongodb"

const baseFilter = Object.freeze({
  environment: "production",
  status: "reconciliation_required"
})

const invalid = () => {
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
    invalid()
  }

  const updatedAt = new Date(value.updatedAt)

  if (
    !Number.isFinite(updatedAt.getTime()) ||
    updatedAt.toISOString() !== value.updatedAt
  ) {
    invalid()
  }

  return {
    updatedAt,
    _id: new ObjectId(value._id)
  }
}

function decodeCursor(cursor) {
  if (
    typeof cursor !== "string" ||
    cursor.length < 1 ||
    cursor.length > 256 ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    invalid()
  }

  try {
    const bytes = Buffer.from(cursor, "base64url")

    if (bytes.toString("base64url") !== cursor) {
      invalid()
    }

    return parsePosition(JSON.parse(bytes.toString("utf8")))
  } catch {
    invalid()
  }
}

export function encodeV3ProductionMonitorCursor(record) {
  const position = parsePosition({
    v: 1,
    updatedAt:
      record?.updatedAt instanceof Date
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

export function buildV3ProductionMonitorPage({
  cursor = null,
  pageSize = 25
} = {}) {
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 25
  ) {
    throw new Error("INVALID_V3_MONITOR_PAGE_SIZE")
  }

  const position =
    cursor === null ? null : decodeCursor(cursor)

  return {
    filter: position
      ? {
          ...baseFilter,
          $or: [
            {
              updatedAt: {
                $lt: position.updatedAt
              }
            },
            {
              updatedAt: position.updatedAt,
              _id: { $lt: position._id }
            }
          ]
        }
      : { ...baseFilter },
    sort: { updatedAt: -1, _id: -1 },
    pageSize,
    fetchLimit: pageSize + 1
  }
}

export function parseV3ProductionMonitorPageQuery(query) {
  if (
    !query ||
    typeof query !== "object" ||
    Array.isArray(query) ||
    Object.keys(query).some(
      key => !["cursor", "pageSize"].includes(key)
    )
  ) {
    throw new Error("INVALID_V3_MONITOR_QUERY")
  }

  let pageSize = 25

  if (query.pageSize !== undefined) {
    if (
      typeof query.pageSize !== "string" ||
      !/^(?:[1-9]|1[0-9]|2[0-5])$/.test(query.pageSize)
    ) {
      throw new Error("INVALID_V3_MONITOR_PAGE_SIZE")
    }

    pageSize = Number(query.pageSize)
  }

  return buildV3ProductionMonitorPage({
    cursor:
      query.cursor === undefined
        ? null
        : query.cursor,
    pageSize
  })
}
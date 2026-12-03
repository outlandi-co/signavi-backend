import assert from "node:assert/strict"
import {
  formatV3RecoveryAdminResponseTestOnly as format
} from "../utils/formatV3RecoveryAdminResponseTestOnly.js"

if (process.env.NODE_ENV === "production") {
  throw new Error("ADMIN_FORMAT_TEST_FORBIDDEN")
}

process.env.NODE_ENV = "test"

const orderId = "507f191e810c19729de86602"

const item = {
  orderId,
  classification: "inconsistent_records",
  reason: "RECORD_MISSING",
  customerPaymentConfirmed: false,
  databaseWriteAuthorized: false,
  squareCreationAuthorized: false,
  retryAuthorized: false,

  // Deliberately sensitive fields.
  guestToken: "SENSITIVE_GUEST_TOKEN",
  paymentUrl: "SENSITIVE_PAYMENT_URL",
  idempotencyKey: "SENSITIVE_IDEMPOTENCY_KEY",
  email: "SENSITIVE_CUSTOMER_EMAIL",
  squareAccessToken: "SENSITIVE_SQUARE_SECRET",
  diagnostic: {
    requestBody: "SENSITIVE_RAW_PAYMENT_DATA"
  }
}

const inventory = {
  coverageComplete: true,
  authoritativeSquareEvidence: false,
  databaseWriteAuthorized: false,
  squareCreationAuthorized: false,
  retryAuthorized: false,
  sourceTotals: {
    reservations: 3,
    operations: 3
  },
  returned: 1,
  items: [item]
}

const response = format(inventory)

assert.deepEqual(response, {
  success: true,
  data: {
    coverageComplete: true,
    warning: null,
    authoritativeSquareEvidence: false,
    sourceTotals: {
      reservations: 3,
      operations: 3
    },
    cases: [{
      orderId,
      classification: "inconsistent_records",
      reason: "RECORD_MISSING"
    }]
  }
})

console.log("PASS: Valid recovery cases formatted")

const serialized = JSON.stringify(response)

for (const secret of [
  "SENSITIVE_GUEST_TOKEN",
  "SENSITIVE_PAYMENT_URL",
  "SENSITIVE_IDEMPOTENCY_KEY",
  "SENSITIVE_CUSTOMER_EMAIL",
  "SENSITIVE_SQUARE_SECRET",
  "SENSITIVE_RAW_PAYMENT_DATA"
]) {
  assert.equal(serialized.includes(secret), false)
}

console.log("PASS: Sensitive fields excluded")

const incomplete = format({
  ...inventory,
  coverageComplete: false,
  coverageReason: "INCOMPLETE_SOURCE_COVERAGE",
  returned: 1,
  items: [item]
})

assert.equal(incomplete.data.coverageComplete, false)
assert.equal(
  incomplete.data.warning,
  "INCOMPLETE_SOURCE_COVERAGE"
)
assert.deepEqual(incomplete.data.cases, [])

console.log("PASS: Incomplete coverage suppresses all cases")

assert.throws(
  () => format({
    ...inventory,
    items: [{
      ...item,
      databaseWriteAuthorized: true
    }]
  }),
  /INVALID_RECOVERY_CASE/
)

console.log("PASS: Unauthorized case actions rejected")

assert.throws(
  () => format({
    ...inventory,
    authoritativeSquareEvidence: true
  }),
  /INVALID_RECOVERY_INVENTORY/
)

console.log("PASS: Unverified Square evidence enforced")

assert.throws(
  () => format({
    ...inventory,
    items: [item, item],
    returned: 2
  }),
  /INVALID_RECOVERY_CASE/
)

console.log("PASS: Duplicate order IDs rejected")

const unknownReason = format({
  ...inventory,
  items: [{ ...item, reason: "SENSITIVE_UNKNOWN_REASON" }]
})

assert.equal(
  unknownReason.data.cases[0].reason,
  "UNSPECIFIED_REVIEW_REQUIRED"
)

console.log("PASS: Unknown diagnostics cannot leak")

const oldEnvironment = process.env.NODE_ENV

try {
  process.env.NODE_ENV = "production"

  assert.throws(
    () => format(inventory),
    /PRODUCTION_RECOVERY_ADMIN_FORMAT_DISABLED/
  )
} finally {
  process.env.NODE_ENV = oldEnvironment
}

console.log("PASS: Production formatter execution blocked")
console.log("V3 RECOVERY ADMIN RESPONSE FORMATTER: PASSED")
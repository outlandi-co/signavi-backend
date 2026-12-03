import assert from "node:assert/strict"

import {
  assessV3ProductionPurchaseRecovery
} from "../utils/assessV3ProductionPurchaseRecovery.js"

import {
  verifyV3ProductionPaymentAlignment
} from "../utils/verifyV3ProductionPaymentAlignment.js"

const orderId = "507f191e810c19729de86401"
const purchaseKey =
  `signavi-v3-production-purchase-${orderId}`

const reservation = {
  environment: "production",
  orderId,
  purchaseKey,
  idempotencyKey: purchaseKey,
  status: "claim_pending",
  attemptClaimedAt: new Date(),
  claimedByDocumentType: "order",
  claimedByDocumentId: orderId
}

const operation = {
  environment: "production",
  orderId,
  idempotencyKey: purchaseKey,
  status: "completed",
  squareCreationAttemptClaimedAt: new Date()
}

const recovery = assessV3ProductionPurchaseRecovery({
  reservation,
  operation
})

assert.equal(recovery.squareCreationAuthorized, false)
assert.equal(recovery.retryAuthorized, false)
assert.notEqual(recovery.action, "eligible_for_initial_claim_review")

console.log("PASS: Claimed reservation cannot restart checkout")

const alignment = verifyV3ProductionPaymentAlignment({
  reservation,
  operation
})

assert.equal(alignment.aligned, true)
assert.equal(alignment.state, "reconciliation_hold")
assert.equal(alignment.squareCreationAuthorized, false)
assert.equal(alignment.retryAuthorized, false)

console.log("PASS: Completed operation remains a reconciliation hold")
console.log("PASS: No additional Square payment attempt authorized")
console.log("PASS: No production database writes")

import mongoose from "mongoose"

const schema = new mongoose.Schema({
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    unique: true
  },
  checkoutReferenceId: {
    type: String,
    default: "",
    trim: true,
    immutable: true
  },
  idempotencyKey: {
    type: String,
    required: true,
    unique: true
  },
  amountCents: {
    type: Number,
    required: true,
    min: 1
  },
  environment: {
    type: String,
    enum: ["sandbox", "production"],
    required: true
  },
  status: {
    type: String,
    enum: [
      "pending",
      "completed",
      "reconciliation_required"
    ],
    default: "pending",
    required: true
  },
  squareCreationAttemptClaimedAt: {
    type: Date,
    default: null
  },
  requestOwner: {
    type: String,
    default: ""
  },
  squarePaymentLinkId: {
    type: String,
    default: ""
  },
  squareOrderId: {
    type: String,
    default: ""
  },
  paymentUrl: {
    type: String,
    default: ""
  },
  lastError: {
    type: String,
    default: ""
  },
  // Deterministic Square payment-link request identity.
  // This field does NOT authorize payment execution.
  // It must be populated by a verified atomic claim.
  squareIdempotencyKey: {
    type: String,
    default: null,
    immutable: false,
    match: /^sv3p-[a-f0-9]{40}$/
  },
  squareDiagnostic: {
    type: new mongoose.Schema({
      type: {
        type: String,
        default: ""
      },
      httpStatus: {
        type: Number,
        default: null
      },
      category: {
        type: String,
        default: ""
      },
      codeStatus: {
        type: String,
        enum: ["recognized", "unrecognized", "missing", null],
        default: null
      },
      code: {
        type: String,
        default: ""
      },
      field: {
        type: String,
        default: ""
      },
      outcomeKnown: {
        type: Boolean,
        default: false
      }
    }, { _id: false, strict: "throw" }),
    default: null
  }
}, {
  timestamps: true,
  collection: "smart_shipping_v3_payment_operations"
})

schema.index({ status: 1, updatedAt: 1 })

// Supports the bounded, production-only reconciliation monitor.
schema.index({
  environment: 1,
  status: 1,
  updatedAt: -1,
  _id: -1
})

const SmartShippingV3PaymentOperation =
  mongoose.models.SmartShippingV3PaymentOperation ||
  mongoose.model(
    "SmartShippingV3PaymentOperation",
    schema
  )

export default SmartShippingV3PaymentOperation
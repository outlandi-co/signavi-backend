
/* ================= LOAD ENV FIRST ================= */

import "dotenv/config"

import express from "express"
import mongoose from "mongoose"
import cookieParser from "cookie-parser"
import http from "http"
import { Server } from "socket.io"
import cors from "cors"
import path from "path"
import fs from "fs"
import { fileURLToPath } from "url"

/* ================= MODELS ================= */

import Order from "./models/Order.js"

/* ================= ROUTES ================= */

import materialRoutes from "./routes/materialRoutes.js"
import supplierRoutes from "./routes/supplierRoutes.js"
import purchaseOrderRoutes from "./routes/purchaseOrderRoutes.js"
import estimateRoutes from "./routes/estimateRoutes.js"

import { connectStudioDatabase } from "./config/studioDatabase.js";
import { connectStoreDatabase } from "./config/storeDatabase.js";
import { initializeShippingProfileDatabases } from "./services/initializeShippingProfileDatabases.js";
import { shouldInitializeIsolatedDatabases } from "./services/shouldInitializeIsolatedDatabases.js";
import productRoutes from "./routes/products.js"
import { requireAuth } from "./middleware/auth.js"
import orderRoutes from "./routes/orders.js"
import invoiceRoutes from "./routes/invoiceRoutes.js"

import authRoutes from "./routes/authRoutes.js"
import logoutRoutes from "./routes/logout.js"
import cartRoutes from "./routes/cart.js"
import productionRoutes from "./routes/production.js"
import quoteRoutes from "./routes/quotes.js"
import expenseRoutes from "./routes/expenses.js"
import pricingRoutes from "./routes/pricing.js"
import customerRoutes from "./routes/customers.js"

import squareRoutes from "./routes/square.js"
import squareWebhook from "./routes/squareWebhook.js"
import shippingRoutes, { createConfiguredV3StorefrontShippingQuoteRouter } from "./routes/shipping.js"

import adminEmailRoutes from "./routes/admin/adminEmailRoutes.js"
import adminEmailThreadRoutes from "./routes/admin/adminEmailThreadRoutes.js"
import adminEmailWebhookRoutes from "./routes/admin/adminEmailWebhookRoutes.js"

import supportRoutes from "./routes/support/supportRoutes.js"
import aiChatRoutes from "./routes/aiChat.js"
import orderWorkflowRoutes from "./routes/orderWorkflowRoutes.js"
import shippingPackagesRoutes from "./routes/shippingPackages.js"
import shippingPackingProfilesRoutes from "./routes/shippingPackingProfiles.js"
import notificationRoutes from "./routes/notifications.js"

import instagramRoutes from "./routes/instagramRoutes.js"
import socialRoutes from "./routes/socialRoutes.js"
import tiktokRoutes from "./routes/tiktokRoutes.js"

/* ================= PATH SETUP ================= */

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const uploadDir =
  process.env.UPLOAD_DIR ||
  path.join(process.cwd(), "uploads")

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true })
}

console.log("Ã°Å¸â€œÂ Upload directory:", uploadDir)

/* ================= APP ================= */

const app = express()
const server = http.createServer(app)

console.log("\nÃ°Å¸â€Â¥ SERVER READY Ã°Å¸Å¡â‚¬\n")

/* ================= CORS ================= */

const allowedOrigins = [
  "https://signavistudio.store",
  "https://signavi-studio-fp66uzmg0-signavistudio-9574s-projects.vercel.app",
  "https://www.signavistudio.store",
  "https://signavi.store",
  "https://www.signavi.store",
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:3000",
  "https://signavi-studio-osb4608sk-signavistudio-9574s-projects.vercel.app",
  "https://signavi-studio-git-develop-v2-signavistudio-9574s-projects.vercel.app",
  "https://signavi-studio-git-feature-02087a-signavistudio-9574s-projects.vercel.app"
]

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true)
    }

    if (allowedOrigins.includes(origin)) {
      return callback(null, true)
    }

    console.warn("Ã¢ÂÅ’ CORS BLOCKED:", origin)

    return callback(
      new Error(`Not allowed by CORS: ${origin}`)
    )
  },

  credentials: true,

  methods: [
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "OPTIONS"
  ],

  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "x-signavi-guest-checkout-token",
    "x-signavi-storefront-attempt-key",
    "x-signavi-storefront-recovery-secret",
    "x-signavi-v3-sandbox-mode"
  ],

  optionsSuccessStatus: 204
}

app.use(cors(corsOptions))

/* ================= REQUEST DEBUG ================= */

app.use((req, res, next) => {
  console.log(
    "Ã°Å¸Å’Â ORIGIN:",
    req.headers.origin || "No origin"
  )

  console.log(
    "Ã¢Å¾Â¡Ã¯Â¸Â REQUEST:",
    req.method,
    req.originalUrl
  )

  next()
})

/* ================= SQUARE WEBHOOK RAW BODY ================= */

app.use(
  "/api/square/webhook",
  express.raw({
    type: "application/json"
  })
)

app.use(
  "/api/square",
  squareWebhook
)

/* ================= JSON ================= */

app.use(
  express.json({
    strict: true,
    limit: "2mb"
  })
)

app.use(
  express.urlencoded({
    extended: true
  })
)

app.use((err, req, res, next) => {
  if (
    err instanceof SyntaxError &&
    "body" in err
  ) {
    console.error(
      "Ã¢ÂÅ’ BAD JSON:",
      err.message
    )

    return res.status(400).json({
      success: false,
      message: "Invalid JSON format"
    })
  }

  next()
})

/* ================= MIDDLEWARE ================= */

app.use(cookieParser())

app.use(
  "/uploads",
  express.static(uploadDir)
)

app.use(
  "/uploads/proofs",
  express.static(
    path.join(
      uploadDir,
      "proofs"
    )
  )
)

/* ================= HEALTH ================= */

app.get("/api/ping", (req, res) => {
  res.json({
    success: true,
    message: "SignaVi backend is running"
  })
})

/* ================= CSV HELPERS ================= */

const csvEscape = (value) => {
  if (
    value === null ||
    value === undefined
  ) {
    return ""
  }

  const stringValue =
    String(value).replace(
      /"/g,
      '""'
    )

  return `"${stringValue}"`
}

const formatCSVDateTime = (value) => {
  if (!value) {
    return ""
  }

  return new Date(
    value
  ).toLocaleString()
}

const formatCSVDate = (value) => {
  if (!value) {
    return ""
  }

  return new Date(
    value
  ).toLocaleDateString()
}

const sendCSV = (
  res,
  filename,
  rows
) => {
  const csv = rows
    .map((row) =>
      row
        .map(csvEscape)
        .join(",")
    )
    .join("\n")

  res.setHeader(
    "Content-Type",
    "text/csv"
  )

  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${filename}"`
  )

  res.send(csv)
}

/* ================= EXPORT ORDERS CSV ================= */

app.get(
  "/api/orders/export",
  async (req, res) => {
    try {
      const orders =
        await Order.find()
          .sort({
            createdAt: -1
          })

      const rows = [
        [
          "Order ID",
          "Customer Name",
          "Email",
          "Phone",
          "Status",
          "Payment Status",
          "Payment Method",
          "Square Payment ID",
          "Subtotal",
          "Tax",
          "Shipping",
          "Final Price",
          "COGS",
          "Profit",
          "Margin %",
          "Created At",
          "Paid At",
          "Production Started At",
          "Shipping Started At",
          "Shipped At",
          "Delivered At",
          "Archived At"
        ],

        ...orders.map(
          (order) => [
            order._id,
            order.customerName || "",
            order.email || "",
            order.phone || "",
            order.status || "",
            order.paymentStatus || "",
            order.paymentMethod || "",
            order.squarePaymentId || "",

            Number(
              order.subtotal || 0
            ).toFixed(2),

            Number(
              order.tax || 0
            ).toFixed(2),

            Number(
              order.shipping || 0
            ).toFixed(2),

            Number(
              order.finalPrice ||
              order.price ||
              0
            ).toFixed(2),

            Number(
              order.cogs || 0
            ).toFixed(2),

            Number(
              order.profit || 0
            ).toFixed(2),

            Number(
              order.margin || 0
            ).toFixed(2),

            formatCSVDateTime(
              order.createdAt
            ),

            formatCSVDateTime(
              order.paidAt
            ),

            formatCSVDateTime(
              order.customQuotePaidAt
            ),

            formatCSVDateTime(
              order.shippingStartedAt
            ),

            formatCSVDateTime(
              order.shippedAt
            ),

            formatCSVDateTime(
              order.deliveredAt
            ),

            formatCSVDateTime(
              order.archivedAt
            )
          ]
        )
      ]

      sendCSV(
        res,
        "signavi-orders.csv",
        rows
      )
    } catch (err) {
      console.error(
        "Ã¢ÂÅ’ ORDERS CSV ERROR:",
        err
      )

      res.status(500).json({
        success: false,
        message: "Failed to export orders CSV",
        error: err.message
      })
    }
  }
)

/* ================= EXPORT TAX CSV ================= */

app.get(
  "/api/export-taxes",
  async (req, res) => {
    try {
      const orders =
        await Order.find({
          $or: [
            {
              paymentStatus: "paid"
            },

            {
              paidAt: {
                $ne: null
              }
            },

            {
              status: {
                $in: [
                  "paid",
                  "ready_for_production",
                  "production",
                  "shipping",
                  "shipped",
                  "delivered"
                ]
              }
            }
          ]
        }).sort({
          paidAt: -1,
          createdAt: -1
        })

      const rows = [
        [
          "Paid Date",
          "Created Date",
          "Order ID",
          "Customer",
          "Email",
          "Payment Status",
          "Payment Method",
          "Square Payment ID",
          "Subtotal",
          "Tax Collected",
          "Shipping",
          "Total Paid",
          "COGS",
          "Estimated Profit",
          "Margin %",
          "Status"
        ],

        ...orders.map(
          (order) => [
            formatCSVDate(
              order.paidAt
            ),

            formatCSVDate(
              order.createdAt
            ),

            order._id,
            order.customerName || "",
            order.email || "",
            order.paymentStatus || "",
            order.paymentMethod || "",
            order.squarePaymentId || "",

            Number(
              order.subtotal || 0
            ).toFixed(2),

            Number(
              order.tax || 0
            ).toFixed(2),

            Number(
              order.shipping || 0
            ).toFixed(2),

            Number(
              order.finalPrice ||
              order.price ||
              0
            ).toFixed(2),

            Number(
              order.cogs || 0
            ).toFixed(2),

            Number(
              order.profit || 0
            ).toFixed(2),

            Number(
              order.margin || 0
            ).toFixed(2),

            order.status || ""
          ]
        )
      ]

      sendCSV(
        res,
        "signavi-tax-report.csv",
        rows
      )
    } catch (err) {
      console.error(
        "Ã¢ÂÅ’ TAX CSV ERROR:",
        err
      )

      res.status(500).json({
        success: false,
        message: "Failed to export tax CSV",
        error: err.message
      })
    }
  }
)

/* ================= ROUTES ================= */

/* ================= MATERIAL CATALOG ================= */

app.use(
  "/api/materials",
  materialRoutes
)

console.log(
  "Ã°Å¸â€œÂ¦ MATERIAL CATALOG ROUTE MOUNTED"
)

/* ================= SUPPLIERS ================= */

app.use(
  "/api/suppliers",
  supplierRoutes
)

console.log(
  "Ã°Å¸ÂÂ¢ SUPPLIER ROUTE MOUNTED"
)

/* ================= PURCHASE ORDERS ================= */

app.use(
  "/api/purchase-orders",
  purchaseOrderRoutes
)

console.log(
  "Ã°Å¸â€œâ€¹ PURCHASE ORDER ROUTE MOUNTED"
)

/* ================= ESTIMATES ================= */

app.use(
  "/api/estimates",
  estimateRoutes
)

console.log(
  "Ã°Å¸Â§Â® ESTIMATE ROUTE MOUNTED"
)

/* ================= PRODUCTS ================= */

app.use(
  "/api/products",
  (req, res, next) => {
    const publicRead =
      req.method === "GET" &&
      !req.path.startsWith("/debug")

    if (publicRead) return next()

    return requireAuth(req, res, () => {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Administrator access required"
        })
      }

      return next()
    })
  },
  productRoutes
)

/* ================= ORDERS ================= */

// Corrected: removed an accidental PowerShell command.
app.use(
  "/api/orders",
  orderRoutes
)

console.log(
  "Ã°Å¸â€Â¥ ORDERS ROUTES ACTIVE"
)

/* ================= INVOICES ================= */

app.use(
  "/api/invoices",
  invoiceRoutes
)

console.log(
  "Ã°Å¸Â§Â¾ INVOICE ROUTE MOUNTED"
)

/* ================= AUTH ================= */

app.use(
  "/api/auth",
  authRoutes
)

console.log(
  "Ã°Å¸â€Â AUTH ROUTES LOADED"
)

app.use(
  "/api/logout",
  logoutRoutes
)

/* ================= CART ================= */

app.use(
  "/api/cart",
  cartRoutes
)

/* ================= PRODUCTION ================= */

app.use(
  "/api/production",
  productionRoutes
)

/* ================= QUOTES ================= */

app.use(
  "/api/quotes",
  quoteRoutes
)

console.log(
  "Ã°Å¸â€Â¥ QUOTES ROUTE LOADED"
)

/* ================= EXPENSES / PRICING / CUSTOMERS ================= */

app.use(
  "/api/expenses",
  expenseRoutes
)

app.use(
  "/api/pricing",
  pricingRoutes
)

app.use(
  "/api/customers",
  customerRoutes
)

/* ================= SQUARE ================= */

app.use(
  "/api/square",
  squareRoutes
)

console.log(
  "Ã°Å¸â€™Â³ SQUARE ROUTE LOADED"
)

/* ================= SHIPPING ================= */

app.use(
  "/api/shipping",
  shippingRoutes
)
// V3 storefront shipping quotes are disabled by default.
// This flag does not authorize Square payment execution.
// Production cannot activate this endpoint through the flag.
if (
  process.env.NODE_ENV !== "production" &&
  process.env.ENABLE_V3_STOREFRONT_SHIPPING_QUOTES === "true"
) {
  app.use(
    "/api/v3/shipping",
    createConfiguredV3StorefrontShippingQuoteRouter()
  )
}

app.use("/api/shipping-packages", shippingPackagesRoutes)

if (
  process.env.NODE_ENV !== "production" &&
  process.env.SIGNAVI_PACKING_PROFILE_ADMIN_ENABLED === "true"
) {
  app.use(
    "/api/shipping-packing-profiles",
    shippingPackingProfilesRoutes
  );
}

/* ================= ORDER WORKFLOW ================= */

app.use(
  "/api/order-workflow",
  orderWorkflowRoutes
)

/* ================= NOTIFICATIONS ================= */

app.use(
  "/api/notifications",
  requireAuth,
  (req, res, next) => {
    if (req.user?.role !== "admin") {
      return res.status(403).json({
        message: "Administrator access required"
      })
    }

    return next()
  },
  notificationRoutes
)

console.log(
  "Ã°Å¸â€œÂ¥ NOTIFICATION ROUTE MOUNTED"
)

/* ================= AI CHAT ================= */

app.use(
  "/api/ai-chat",
  aiChatRoutes
)

console.log(
  "Ã°Å¸Â¤â€“ AI CHAT ROUTE MOUNTED"
)

/* ================= ADMIN EMAIL ================= */

app.use(
  "/api/admin-email",
  adminEmailRoutes
)

console.log(
  "Ã°Å¸â€œÂ§ ADMIN EMAIL ROUTE MOUNTED"
)

/* ================= ADMIN EMAIL THREADS ================= */

app.use(
  "/api/admin-email-threads",
  adminEmailThreadRoutes
)

console.log(
  "Ã°Å¸â€™Â¬ ADMIN EMAIL THREAD ROUTE MOUNTED"
)

/* ================= EMAIL WEBHOOKS ================= */

app.use(
  "/api/admin-email-webhook",
  adminEmailWebhookRoutes
)

console.log(
  "Ã°Å¸â€œÂ¨ ADMIN EMAIL WEBHOOK ROUTE MOUNTED"
)

/* ================= SUPPORT ================= */

app.use(
  "/api/support",
  supportRoutes
)

console.log(
  "Ã°Å¸â€ºÅ¸ SUPPORT ROUTE MOUNTED"
)

/* ================= INSTAGRAM ================= */

app.use(
  "/api/instagram",
  instagramRoutes
)

console.log(
  "Ã°Å¸â€œÂ¸ INSTAGRAM ROUTE MOUNTED"
)

/* ================= SOCIAL PUBLISHER ================= */

app.use(
  "/api/social",
  socialRoutes
)

console.log(
  "Ã°Å¸Å’Â SOCIAL PUBLISHER ROUTE MOUNTED"
)

/* ================= TIKTOK ================= */

app.use(
  "/api/tiktok",
  tiktokRoutes
)

console.log(
  "Ã°Å¸Å½Âµ TIKTOK ROUTE MOUNTED"
)

/* ================= SOCKET ================= */

const io = new Server(
  server,
  {
    cors: {
      origin: allowedOrigins,

      methods: [
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE"
      ],

      credentials: true
    }
  }
)

app.set(
  "io",
  io
)

io.on(
  "connection",
  (socket) => {
    console.log(
      "Ã°Å¸Å¸Â¢ Socket connected:",
      socket.id
    )

    socket.on(
      "support:new-message",
      (data) => {
        io.emit(
          "support:new-message",
          data
        )
      }
    )

    socket.on(
      "disconnect",
      () => {
        console.log(
          "Ã°Å¸â€Â´ Socket disconnected:",
          socket.id
        )
      }
    )
  }
)

/* ================= 404 ================= */

app.use(
  (req, res) => {
    res
      .status(404)
      .json({
        success: false,
        message:
          `Route not found: ${req.method} ${req.originalUrl}`
      })
  }
)

/* ================= ERROR ================= */

app.use(
  (err, req, res, next) => {
    console.error(
      "Ã¢ÂÅ’ GLOBAL ERROR:",
      err
    )

    res
      .status(500)
      .json({
        success: false,
        message: "Server error"
      })
  }
)

/* ================= START ================= */

mongoose
  .connect(
    process.env.MONGO_URI
  )
  .then(async () => {

    const shippingDatabasesReady =
      await initializeShippingProfileDatabases({
        enabled: shouldInitializeIsolatedDatabases({
          environment: process.env.NODE_ENV,
          productIsolation:
            process.env.SIGNAVI_PRODUCT_DATABASE_ISOLATION,
          shippingProfileIsolation:
            process.env.SIGNAVI_SHIPPING_PROFILE_ISOLATION
        }),
        environment: process.env.NODE_ENV,
        connectStore: connectStoreDatabase,
        connectStudio: connectStudioDatabase
      });

    if (shippingDatabasesReady) {
      console.log(
        "Shipping profile isolation database connections ready"
      );
    }


    // Signavi Studio isolation rollout.
    // Disabled unless explicitly enabled by configuration.
    // Do not enable before Studio model and route isolation is verified.
    if (process.env.STUDIO_DATABASE_ENABLED === "true") {
      await connectStudioDatabase();
      console.log("Dedicated Signavi Studio database connected");
    }
    console.log(
      "Ã¢Å“â€¦ Mongo connected"
    )

    const PORT =
      process.env.PORT ||
      5050

    server.listen(
      PORT,
      () => {
        console.log(
          `Ã°Å¸Å¡â‚¬ Server running on ${PORT}`
        )
      }
    )
  })
  .catch((err) => {
    console.error(
      "Ã¢ÂÅ’ DB ERROR:",
      err
    )
  })

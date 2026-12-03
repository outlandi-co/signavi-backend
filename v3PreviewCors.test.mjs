import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const source = readFileSync(
  new URL("./server.js", import.meta.url),
  "utf8"
)

const match = source.match(
  /const allowedOrigins\s*=\s*\[([\s\S]*?)\]/
)

assert.ok(match, "CORS allowlist must exist")

const origins = Array.from(
  match[1].matchAll(/"([^"]+)"/g),
  (entry) => entry[1]
)

const previewOrigin =
  "https://signavi-studio-fp66uzmg0-signavistudio-9574s-projects.vercel.app"

test("allows the exact V3 preview origin", () => {
  assert.ok(origins.includes(previewOrigin))
})

test("preserves production Studio origin", () => {
  assert.ok(origins.includes("https://signavistudio.store"))
})

test("rejects unapproved Vercel preview origins", () => {
  assert.equal(
    origins.includes("https://unapproved-preview.vercel.app"),
    false
  )
})

test("does not contain a wildcard origin", () => {
  assert.equal(origins.includes("*"), false)
})
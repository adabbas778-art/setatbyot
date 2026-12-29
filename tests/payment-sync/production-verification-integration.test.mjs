import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import { SignJWT } from "jose";

const BOOKING = "11111111-1111-4111-8111-111111111111";
const ORDER = "22222222-2222-4222-8222-222222222222";
const TX = "LOCAL-FAKE-TRANSACTION-001";
const ADMIN_KEY = "local-test-admin-key-32-characters-minimum";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048
});

const jwk = {
  ...publicKey.export({ format: "jwk" }),
  kid: "local-production-test-key",
  alg: "RS256"
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@netlify/database") {
      return {
        url: "data:text/javascript," + encodeURIComponent(
          "export const getDatabase = () => globalThis.__prodTestDb;"
        ),
        shortCircuit: true
      };
    }
    return nextResolve(specifier, context);
  }
});

const { default: verify } = await import(
  "../../production-payment-drafts/verify-production-payment-result.mjs"
);

const { default: retry } = await import(
  "../../production-payment-drafts/retry-production-catering-payment-sync.mjs"
);

let order;
let syncWorks;
let cateringCalls;

beforeEach(() => {
  process.env.PRODUCTION_PAYMENTS_ENABLED = "true";
  process.env.PRODUCTION_CATERING_BRIDGE_URL =
    "https://local-catering.test";
  process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET = "LOCAL_ONLY";
  process.env.PRODUCTION_CATERING_SYNC_ADMIN_KEY = ADMIN_KEY;

  syncWorks = true;
  cateringCalls = 0;

  order = {
    order_id: ORDER,
    catering_order_id: BOOKING,
    amount: "10.12",
    currency: "JOD",
    status: "pending",
    transaction_id: null,
    session_kid: jwk.kid,
    session_public_key: jwk,
    catering_synced_at: null,
    catering_sync_claimed_at: null
  };

  globalThis.__prodTestDb = {
    sql: async (parts, ...values) => {
      const q = parts.join("?").replace(/\s+/g, " ").trim();

      if (
        q.includes("SELECT") &&
        q.includes("FROM production_payment_orders")
      ) {
        if (values[0] !== ORDER) return [];
        return [{ ...order }];
      }

      if (
        q.includes("UPDATE production_payment_orders") &&
        q.includes("status = 'paid'") &&
        q.includes("paid_at = NOW()")
      ) {
        if (order.status !== "pending") return [];
        order.status = "paid";
        order.transaction_id = values[0];
        return [{ ...order }];
      }

      if (
        q.includes("UPDATE production_payment_orders") &&
        q.includes("SET catering_sync_claimed_at = NOW()")
      ) {
        if (
          order.status !== "paid" ||
          order.catering_synced_at !== null ||
          order.catering_sync_claimed_at !== null
        ) return [];

        order.catering_sync_claimed_at =
          "2026-12-28 17:00:00+03";

        return [{ ...order }];
      }

      if (
        q.includes("UPDATE production_payment_orders") &&
        q.includes("catering_synced_at = COALESCE")
      ) {
        if (
          order.status !== "paid" ||
          order.catering_synced_at !== null
        ) return [];

        order.catering_synced_at =
          "2026-12-28 17:01:00+03";
        order.catering_sync_claimed_at = null;
        return [{ order_id: ORDER }];
      }

      throw new Error("Unexpected SQL: " + q);
    }
  };

  globalThis.fetch = async (url) => {
    if (
      String(url) !==
      "https://local-catering.test/api/internal/confirm-payment"
    ) {
      throw new Error("External request blocked: " + url);
    }

    cateringCalls++;

    return syncWorks
      ? Response.json({ success: true, status: "paid" })
      : Response.json({ error: "Simulated outage" }, {
          status: 503
        });
  };
});

async function signedResult(status = "AUTHORIZED", changes = {}) {
  return new SignJWT({
    id: TX,
    status,
    outcome: status,
    details: {
      processorInformation: {
        responseCode: status === "AUTHORIZED" ? "00" : "05",
        approvalCode: status === "AUTHORIZED" ? "TEST123" : ""
      },
      orderInformation: {
        amountDetails: {
          authorizedAmount: changes.amount ?? "10.12",
          totalAmount: changes.amount ?? "10.12",
          currency: "JOD"
        }
      }
    }
  })
    .setProtectedHeader({
      alg: "RS256",
      kid: jwk.kid
    })
    .sign(privateKey);
}

async function verifyRequest(jwt) {
  return verify(
    new Request(
      "https://setatbyot.com/.netlify/functions/verify-production-payment-result",
      {
        method: "POST",
        headers: {
          Origin: "https://setatbyot.com",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          orderId: ORDER,
          resultJWT: jwt
        })
      }
    ),
    { deploy: { context: "production" } }
  );
}

test("Authorized signed payment confirms booking", async () => {
  const response = await verifyRequest(await signedResult());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.paymentConfirmed, true);
  assert.equal(body.cateringSynced, true);
  assert.equal(order.status, "paid");
  assert.ok(order.catering_synced_at);
  assert.equal(cateringCalls, 1);
});

test("Declined payment stays unpaid", async () => {
  const response = await verifyRequest(
    await signedResult("DECLINED")
  );

  assert.equal(response.status, 422);
  assert.equal(order.status, "pending");
  assert.equal(cateringCalls, 0);
});

test("Wrong amount cannot confirm payment", async () => {
  const response = await verifyRequest(
    await signedResult("AUTHORIZED", { amount: "20.12" })
  );

  assert.equal(response.status, 422);
  assert.equal(order.status, "pending");
  assert.equal(cateringCalls, 0);
});

test("Tampered bank signature is rejected", async () => {
  const valid = await signedResult();
  const parts = valid.split(".");
  const signature = parts[2];

  parts[2] =
    (signature[0] === "A" ? "B" : "A") +
    signature.slice(1);

  const response = await verifyRequest(parts.join("."));

  assert.notEqual(response.status, 200);
  assert.equal(order.status, "pending");
  assert.equal(cateringCalls, 0);
});

test("Catering failure preserves paid status", async () => {
  syncWorks = false;

  const response = await verifyRequest(await signedResult());
  const body = await response.json();

  assert.equal(response.status, 202);
  assert.equal(body.paymentConfirmed, true);
  assert.equal(body.cateringSynced, false);
  assert.equal(order.status, "paid");
  assert.equal(order.catering_synced_at, null);
});

test("Authorized admin can retry catering synchronization", async () => {
  order.status = "paid";
  order.transaction_id = TX;

  const response = await retry(
    new Request(
      "https://setatbyot.com/.netlify/functions/retry-production-catering-payment-sync",
      {
        method: "POST",
        headers: {
          "x-sync-admin-key": ADMIN_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ orderId: ORDER })
      }
    ),
    { deploy: { context: "production" } }
  );

  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.cateringSynced, true);
  assert.ok(order.catering_synced_at);
  assert.equal(cateringCalls, 1);
});

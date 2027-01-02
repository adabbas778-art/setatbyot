import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Replace external imports with local, in-memory mocks.
const mockModules = {
  "@netlify/database":
    "export const getDatabase = () => globalThis.__paymentTestDb;",
  jose:
    `export const decodeJwt = () => ({
      flx: { jwk: {
        kty: "RSA", kid: "test-key",
        n: "test-modulus", e: "AQAB"
      }}
    });`
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(mockModules, specifier)) {
      return {
        url: "data:text/javascript," +
          encodeURIComponent(mockModules[specifier]),
        shortCircuit: true
      };
    }
    return nextResolve(specifier, context);
  }
});

const { default: handler } = await import(
  "../../netlify/functions/create-production-payment-session.mjs"
);

let BOOKING; let TEST_AMOUNT;
const BASE = "https://sandbox.example.test";

let claims;
let payments;
let bankCalls;
let bankFailure;

beforeEach(() => {
  BOOKING = '5edad5df-f222-4e12-90dd-e66ce0716ce6';
  TEST_AMOUNT = '1.000';
  process.env.PRODUCTION_PAYMENTS_ENABLED = "true";
  claims = new Map();
  payments = new Map();
  bankCalls = 0;
  bankFailure = false;

  process.env.BANK_ETIHAD_PRODUCTION_TOKEN = "LOCAL_TEST_TOKEN";
  process.env.PRODUCTION_CATERING_BRIDGE_URL = "https://mock-catering.test";
  process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET = "LOCAL_TEST_SECRET";

  globalThis.__paymentTestDb = {
    sql: async (parts, ...values) => {
      const sql = parts.join("?").replace(/\s+/g, " ");

      if (sql.includes("SELECT order_id, status") &&
          sql.includes("FROM production_payment_orders")) {
        const found = payments.get(values[0]);
        return found
          ? [{ order_id: found.id, status: found.status }]
          : [];
      }

      if (sql.includes(
        "INSERT INTO production_payment_session_claims"
      )) {
        const [bookingId, paymentId] = values;

        if (claims.has(bookingId)) return [];

        claims.set(bookingId, {
          paymentId,
          status: "creating"
        });

        return [{ payment_order_id: paymentId }];
      }

      if (sql.includes(
        "UPDATE production_payment_session_claims"
      )) {
        const [bookingId, paymentId] = values;
        const claim = claims.get(bookingId);

        if (!claim ||
            claim.paymentId !== paymentId ||
            claim.status !== "creating") {
          return [];
        }

        claim.status = sql.includes("'requires_review'")
          ? "requires_review"
          : "session_created";

        return [{ payment_order_id: paymentId }];
      }

      if (sql.includes(
        "INSERT INTO production_payment_orders"
      )) {
        const [id, bookingId] = values;

        if (payments.has(bookingId)) {
          const error = new Error("Unique violation");
          error.code = "23505";
          throw error;
        }

        payments.set(bookingId, {
          id,
          status: "pending"
        });

        return [{ order_id: id }];
      }

      throw new Error("Unexpected SQL in test: " + sql);
    }
  };

  globalThis.fetch = async (url) => {
    const target = String(url);

    if (target.endsWith("/api/internal/payment-order")) {
      return Response.json({
        orderId: BOOKING,
        amount: TEST_AMOUNT,
        currency: "JOD"
      });
    }

    if (target.includes("merchant-order-token.bankaletihad.com")) {
      bankCalls++;

      if (bankFailure) {
        throw new Error("Simulated bank connection failure");
      }

      return Response.json({
        token: "LOCAL_FAKE_TOKEN",
        clientLibrary: "https://example.test/mock.js",
        clientLibraryIntegrity: "sha384-localtest"
      });
    }

    throw new Error("External request blocked: " + target);
  };
});

function makeRequest() {
  return new Request(
    BASE + "/.netlify/functions/create-production-payment-session",
    {
      method: "POST",
      headers: {
        origin: BASE,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        cateringOrderId: BOOKING,
        paymentToken: "LOCAL_TEST_LINK"
      })
    }
  );
}

function runHandler() {
  return handler(makeRequest(), {
    deploy: { context: "production" }
  });
}

test("Successful session is saved", async () => {
  const response = await runHandler();

  assert.equal(response.status, 200);
  assert.equal(bankCalls, 1);
  assert.equal(payments.get(BOOKING)?.status, "pending");
  assert.equal(claims.get(BOOKING)?.status, "session_created");
});

test("Bank failure requires review", async () => {
  bankFailure = true;

  const response = await runHandler();

  assert.equal(response.status, 502);
  assert.equal(bankCalls, 1);
  assert.equal(claims.get(BOOKING)?.status, "requires_review");
  assert.equal(payments.size, 0);

  const retry = await runHandler();
  assert.equal(retry.status, 409);
  assert.equal(bankCalls, 1);
});

test("Concurrent requests create only one bank session", async () => {
  const results = await Promise.all([
    runHandler(),
    runHandler()
  ]);

  assert.deepEqual(
    results.map(r => r.status).sort(),
    [200, 409]
  );

  assert.equal(bankCalls, 1);
  assert.equal(payments.size, 1);
  assert.equal(claims.size, 1);
});


test("Reject unauthorized booking", async () => {
  BOOKING = "11111111-1111-4111-8111-111111111111";

  const response = await runHandler();

  assert.equal(response.status, 403);
  assert.equal((await response.json()).error,
    "Payment is restricted to the authorized test booking");
  assert.equal(bankCalls, 0);
  assert.equal(payments.size, 0);
  assert.equal(claims.size, 0);
});

test("Reject amounts other than one JOD", async () => {
  for (const amount of ["0.990", "1.010", "2.000", "1000.000"]) {
    TEST_AMOUNT = amount;

    const response = await runHandler();

    assert.equal(response.status, 403);
    assert.equal((await response.json()).error,
      "Payment is restricted to the authorized test booking");
    assert.equal(bankCalls, 0);
    assert.equal(payments.size, 0);
    assert.equal(claims.size, 0);
  }
});
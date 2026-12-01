
import { getDatabase } from "@netlify/database";
import {
  decodeProtectedHeader,
  importJWK,
  jwtVerify
} from "jose";

const sameAmount = (value, expected) => {
  if (
    value === null ||
    value === undefined ||
    expected === null ||
    expected === undefined
  ) {
    return false;
  }

  const actual = String(value);
  const required = String(expected);

  if (
    !/^\d+(\.\d+)?$/.test(actual) ||
    !/^\d+(\.\d+)?$/.test(required)
  ) {
    return false;
  }

  return Number(actual) === Number(required);
};

export default async function handler(request, context) {
  const reply = (data, status = 200) =>
    Response.json(data, {
      status,
      headers: {
        "Cache-Control": "no-store"
      }
    });

  if (request.method !== "POST") {
    return reply({ error: "Method not allowed" }, 405);
  }

  // This endpoint must never run on production
  if (context?.deploy?.context !== "deploy-preview") {
    return reply({ error: "Sandbox only" }, 403);
  }

  const origin = new URL(request.url).origin;

  if (request.headers.get("origin") !== origin) {
    return reply({ error: "Invalid origin" }, 403);
  }

  try {
    const body = await request.json();

    const { orderId, resultJWT } = body ?? {};

    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId) ||
      typeof resultJWT !== "string" ||
      resultJWT.length === 0 ||
      resultJWT.length > 20000
    ) {
      return reply({
        error: "Invalid request",
        paymentConfirmed: false
      }, 400);
    }

    const db = getDatabase();

    // Load the pending order from PostgreSQL
    const orders = await db.sql`
      SELECT
        order_id,
        amount,
        currency,
        status,
        session_kid,
        session_public_key
      FROM sandbox_payment_orders
      WHERE order_id = ${orderId}
      LIMIT 1
    `;

    const order = orders[0];

    if (!order || order.status !== "pending") {
      return reply({
        error: "Invalid or already processed order",
        paymentConfirmed: false
      }, 409);
    }

    // Inspect the JWT header before verifying its signature
    const header = decodeProtectedHeader(resultJWT);

    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(header.kid)
    ) {
      return reply({
        error: "Invalid JWT header",
        paymentConfirmed: false
      }, 400);
    }

    // Bank result must belong to this exact checkout session
    if (header.kid !== order.session_kid) {
      return reply({
        error: "Payment session mismatch",
        paymentConfirmed: false
      }, 403);
    }

    const jwk = order.session_public_key;

    if (
      !jwk ||
      jwk.kty !== "RSA" ||
      jwk.kid !== order.session_kid ||
      typeof jwk.n !== "string" ||
      typeof jwk.e !== "string"
    ) {
      return reply({
        error: "Invalid stored session key",
        paymentConfirmed: false
      }, 403);
    }

    // Verify the bank result using this session's stored key
    const publicKey = await importJWK(jwk, "RS256");

    const { payload } = await jwtVerify(
      resultJWT,
      publicKey,
      {
        algorithms: ["RS256"]
      }
    );

    const details = payload.details ?? {};
    const processor = details.processorInformation ?? {};
    const amounts =
      details.orderInformation?.amountDetails ?? {};

    const transactionId = payload.id;

    // Require all bank approval conditions
    const approved =
      payload.status === "AUTHORIZED" &&
      payload.outcome === "AUTHORIZED" &&
      processor.responseCode === "00" &&
      typeof processor.approvalCode === "string" &&
      processor.approvalCode.trim().length > 0 &&
      typeof transactionId === "string" &&
      transactionId.trim().length > 0 &&
      transactionId.length <= 512 &&
      sameAmount(amounts.authorizedAmount, order.amount) &&
      sameAmount(amounts.totalAmount, order.amount) &&
      amounts.currency === order.currency &&
      !payload.errorInformation &&
      !details.errorInformation;

    if (!approved) {
      return reply({
        signatureVerified: true,
        paymentConfirmed: false,
        error: "Payment approval checks failed"
      }, 422);
    }

    // Atomic confirmation:
    // Only an unprocessed order with this session key can be paid.
    //
    // transaction_id has a UNIQUE constraint in the database,
    // so the same bank transaction cannot pay two orders.
    const updated = await db.sql`
      UPDATE sandbox_payment_orders
      SET
        status = 'paid',
        transaction_id = ${transactionId},
        paid_at = NOW()
      WHERE order_id = ${orderId}
        AND status = 'pending'
        AND session_kid = ${header.kid}
        AND transaction_id IS NULL
      RETURNING order_id
    `;

    if (updated.length !== 1) {
      return reply({
        signatureVerified: true,
        paymentConfirmed: false,
        error: "Payment was already processed"
      }, 409);
    }

    // Only a successful database update confirms payment
    return reply({
      signatureVerified: true,
      paymentConfirmed: true,
      orderId,
      message: "Sandbox payment confirmed"
    });

  } catch (error) {
    if (error?.code === "23505") {
      // PostgreSQL UNIQUE violation, including reused bank transaction
      return reply({
        signatureVerified: false,
        paymentConfirmed: false,
        error: "Duplicate bank transaction"
      }, 409);
    }

    console.error("Sandbox payment verification failed:", {
      name: error instanceof Error
        ? error.name
        : "Unknown",
      message: error instanceof Error
        ? error.message
        : "Unknown error"
    });

    return reply({
      signatureVerified: false,
      paymentConfirmed: false,
      error: "Payment result verification failed"
    }, 400);
  }
}

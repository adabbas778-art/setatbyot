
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


async function syncPaymentToCatering(order) {
  const bridgeUrl = process.env.PRODUCTION_CATERING_BRIDGE_URL;
  const bridgeSecret = process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET;

  if (!bridgeUrl || !bridgeSecret) {
    throw new Error("Catering bridge is not configured");
  }

  if (!order.catering_order_id) {
    throw new Error("Payment has no catering booking ID");
  }

  const response = await fetch(
    `${bridgeUrl.replace(/\/$/, "")}/api/internal/confirm-payment`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bridgeSecret}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        orderId: order.catering_order_id,
        transactionId: order.transaction_id,
        amount: String(order.amount),
        currency: order.currency
      }),
      signal: AbortSignal.timeout(20000)
    }
  );

  if (!response.ok) {
    throw new Error(
      `Catering confirmation failed: HTTP ${response.status}`
    );
  }

  const result = await response.json();

  if (result.success !== true || result.status !== "paid") {
    throw new Error("Catering confirmation was not acknowledged");
  }

  return true;
}



async function syncClaimedPayment(db, order) {
  // Reserve the payment atomically before contacting Render.
  const claimed = await db.sql`
    UPDATE production_payment_orders
    SET catering_sync_claimed_at = NOW()
    WHERE order_id = ${order.order_id}
      AND status = 'paid'
      AND catering_order_id IS NOT NULL
      AND transaction_id = ${order.transaction_id}
      AND catering_synced_at IS NULL
      AND (
        catering_sync_claimed_at IS NULL
        OR catering_sync_claimed_at < NOW() - INTERVAL '2 minutes'
      )
    RETURNING
      order_id,
      catering_order_id,
      transaction_id,
      amount,
      currency,
      catering_sync_claimed_at::text AS catering_sync_claimed_at
  `;

  if (claimed.length !== 1) {
    return false;
  }

  const payment = claimed[0];

  // Render must acknowledge the payment before we mark it synced.
  await syncPaymentToCatering(payment);

  const updated = await db.sql`
    UPDATE production_payment_orders
    SET
      catering_synced_at = COALESCE(catering_synced_at, NOW()),
      catering_sync_claimed_at = NULL
    WHERE order_id = ${payment.order_id}
      AND transaction_id = ${payment.transaction_id}
      AND status = 'paid'
      AND catering_synced_at IS NULL
      AND catering_sync_claimed_at = ${payment.catering_sync_claimed_at}::timestamptz
    RETURNING order_id
  `;

  if (updated.length !== 1) {
    throw new Error("Synchronization claim changed before completion");
  }

  return true;
}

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
  if ((context?.deploy?.context !== "production" || process.env.PRODUCTION_PAYMENTS_ENABLED !== "true")) {
    return reply({ error: "Production payments unavailable" }, 403);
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
     !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orderId) ||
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
  catering_order_id,
  amount,
  currency,
  status,
  transaction_id,
  session_kid,
  session_public_key

      FROM production_payment_orders
      WHERE order_id = ${orderId}
      LIMIT 1
    `;

    const order = orders[0];

if (
  !order ||
  (order.status !== "pending" && order.status !== "paid")
) {
  return reply({
    error: "Invalid payment order",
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
      console.warn("PAYMENT_APPROVAL_DIAGNOSTICS", {
        signatureVerified: true,

        statusAuthorized:
          payload.status === "AUTHORIZED",

        outcomeAuthorized:
          payload.outcome === "AUTHORIZED",

        responseCodeApproved:
          processor.responseCode === "00",

        approvalCodePresent:
          typeof processor.approvalCode === "string" &&
          processor.approvalCode.trim().length > 0,

        transactionIdValid:
          typeof transactionId === "string" &&
          transactionId.trim().length > 0 &&
          transactionId.length <= 512,

        authorizedAmountPresent:
          amounts.authorizedAmount != null,

        authorizedAmountMatches:
          sameAmount(amounts.authorizedAmount, order.amount),

        totalAmountPresent:
          amounts.totalAmount != null,

        totalAmountMatches:
          sameAmount(amounts.totalAmount, order.amount),

        currencyMatches:
          amounts.currency === order.currency,

        payloadErrorPresent:
          Boolean(payload.errorInformation),

        detailsErrorPresent:
          Boolean(details.errorInformation)
      });
      return reply({
        signatureVerified: true,
        paymentConfirmed: false,
        error: "Payment approval checks failed"
      }, 422);
    }


    // Retry synchronization only after verifying the bank JWT.
    if (order.status === "paid") {
      if (
        !order.catering_order_id ||
        order.transaction_id !== transactionId
      ) {
        return reply({
          signatureVerified: true,
          paymentConfirmed: false,
          error: "Payment already processed"
        }, 409);
      }

      const syncStatus = await db.sql`
  SELECT catering_synced_at
  FROM production_payment_orders
  WHERE order_id = ${orderId}
    AND transaction_id = ${transactionId}
    AND status = 'paid'
  LIMIT 1
`;

if (syncStatus[0]?.catering_synced_at) {
  return reply({
    signatureVerified: true,
    paymentConfirmed: true,
    cateringSynced: true,
    orderId,
    message: "Payment already synchronized with catering"
  });
}

      try {
  const synced = await syncClaimedPayment(db, order);

 if (!synced) {
  const current = await db.sql`
    SELECT catering_synced_at
    FROM production_payment_orders
    WHERE order_id = ${orderId}
      AND transaction_id = ${transactionId}
      AND status = 'paid'
    LIMIT 1
  `;

  const alreadySynced = Boolean(current[0]?.catering_synced_at);

  return reply({
    signatureVerified: true,
    paymentConfirmed: true,
    cateringSynced: alreadySynced,
    orderId,
    message: alreadySynced
      ? "Payment already synchronized with catering"
      : "Payment confirmed; synchronization in progress"
  }, alreadySynced ? 200 : 202);
}
  return reply({
          signatureVerified: true,
          paymentConfirmed: true,
          cateringSynced: true,
          orderId,
          message: "Existing payment synchronized with catering"
        });
      } catch (syncError) {
        console.error("Catering retry failed:", {
          message: syncError instanceof Error
            ? syncError.message
            : "Unknown error"
        });

        return reply({
          signatureVerified: true,
          paymentConfirmed: true,
          cateringSynced: false,
          orderId,
          message: "Payment confirmed; catering synchronization pending"
        }, 202);
      }
    }


    // Atomic confirmation:
    // Only an unprocessed order with this session key can be paid.
    //
    // transaction_id has a UNIQUE constraint in the database,
    // so the same bank transaction cannot pay two orders.
    const updated = await db.sql`
      UPDATE production_payment_orders
      SET
        status = 'paid',
        transaction_id = ${transactionId},
        paid_at = NOW()
      WHERE order_id = ${orderId}
        AND status = 'pending'
        AND session_kid = ${header.kid}
        AND transaction_id IS NULL
   RETURNING order_id, catering_order_id, amount, currency, transaction_id
    `;

    if (updated.length !== 1) {
      return reply({
        signatureVerified: true,
        paymentConfirmed: false,
        error: "Payment was already processed"
      }, 409);
    }


    // The bank payment is already confirmed in Netlify.
    // A Render connection failure must not erase that fact.
    if (updated[0].catering_order_id) {
      try {
           const synced = await syncClaimedPayment(db, updated[0]);

    if (!synced) {
      return reply({
        signatureVerified: true,
        paymentConfirmed: true,
        cateringSynced: false,
        orderId,
        message: "Payment confirmed; synchronization already in progress"
      }, 202);
    }
      } catch (syncError) {
        console.error("Catering payment sync failed:", {
          message: syncError instanceof Error
            ? syncError.message
            : "Unknown error"
        });

        return reply({
          signatureVerified: true,
          paymentConfirmed: true,
          cateringSynced: false,
          orderId,
          message: "Payment confirmed; catering synchronization pending"
        }, 202);
      }
    }

    return reply({
      signatureVerified: true,
      paymentConfirmed: true,
      cateringSynced: Boolean(updated[0].catering_order_id),
      orderId,
      message: "Production payment confirmed"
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

    console.error("Production payment verification failed:", {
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

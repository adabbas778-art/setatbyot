import { getDatabase } from "@netlify/database";
import { createHash, timingSafeEqual } from "node:crypto";

function reply(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function validAdminKey(provided, expected) {
  if (
    typeof provided !== "string" ||
    typeof expected !== "string" ||
    expected.length < 32
  ) {
    return false;
  }

  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();

  return timingSafeEqual(a, b);
}

export default async function handler(request, context) {
  if (request.method !== "POST") {
    return reply({ error: "Method not allowed" }, 405);
  }

  // Allow only enabled production payments.
  if ((context?.deploy?.context !== "production" || process.env.PRODUCTION_PAYMENTS_ENABLED !== "true")) {
    return reply({ error: "Production payments unavailable" }, 403);
  }

  const adminKey = request.headers.get("x-sync-admin-key");

  if (
    !validAdminKey(
      adminKey,
      process.env.PRODUCTION_CATERING_SYNC_ADMIN_KEY
    )
  ) {
    return reply({ error: "Unauthorized" }, 401);
  }

  try {
    const body = await request.json();
    const orderId = body?.orderId;

    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orderId)
    ) {
      return reply({ error: "Invalid order ID" }, 400);
    }

    const db = getDatabase();

   // Atomically claim one eligible payment for synchronization.
const orders = await db.sql`
  UPDATE production_payment_orders
  SET catering_sync_claimed_at = NOW()
  WHERE order_id = ${orderId}
    AND status = 'paid'
    AND catering_order_id IS NOT NULL
    AND transaction_id IS NOT NULL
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
    if (orders.length !== 1) {
      return reply({
        error: "No eligible payment awaiting synchronization"
      }, 409);
    }

    const order = orders[0];

    const bridgeUrl = process.env.PRODUCTION_CATERING_BRIDGE_URL;
    const bridgeSecret = process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET;

    if (!bridgeUrl || !bridgeSecret) {
      throw new Error("Catering bridge is not configured");
    }

    const response = await fetch(
      `${bridgeUrl.replace(/\/$/, "")}/api/internal/confirm-payment`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bridgeSecret}`,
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
      throw new Error("Catering confirmation not acknowledged");
    }

    // Record success only after Render confirms the payment.
   const updated = await db.sql`
  UPDATE production_payment_orders
  SET
    catering_synced_at = COALESCE(catering_synced_at, NOW()),
    catering_sync_claimed_at = NULL
  WHERE order_id = ${order.order_id}
    AND transaction_id = ${order.transaction_id}
    AND status = 'paid'
    AND catering_synced_at IS NULL
    AND catering_sync_claimed_at IS NOT NULL
       AND catering_sync_claimed_at =
        ${order.catering_sync_claimed_at}::timestamptz
      RETURNING order_id
`;

    if (updated.length !== 1) {
      throw new Error("Could not record synchronization");
    }

    return reply({
      success: true,
      paymentConfirmed: true,
      cateringSynced: true,
      orderId
    });
  } catch (error) {
    console.error("Catering synchronization retry failed:", {
      message: error instanceof Error
        ? error.message
        : "Unknown error"
    });

    return reply({
      success: false,
      error: "Synchronization failed; payment status unchanged"
    }, 502);
  }
}
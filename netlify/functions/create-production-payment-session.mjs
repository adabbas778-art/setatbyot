
import { getDatabase } from "@netlify/database";
import { decodeJwt } from "jose";

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export default async function handler(request, context) {
  const json = (data, status = 200) =>
    Response.json(data, {
      status,
      headers: {
        "Cache-Control": "no-store"
      }
    });

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  // Allow only enabled production payments.
  if ((context?.deploy?.context !== "production" || process.env.PRODUCTION_PAYMENTS_ENABLED !== "true")) {
    return json({ error: "Production payments unavailable" }, 403);
  }

  const token = process.env.BANK_ETIHAD_PRODUCTION_TOKEN;

  if (!token) {
    return json({
      error: "Production token not configured"
    }, 503);
  }

  const origin = new URL(request.url).origin;

  if (request.headers.get("origin") !== origin) {
    return json({ error: "Invalid origin" }, 403);
  }

  const bridgeUrl = process.env.PRODUCTION_CATERING_BRIDGE_URL;
  const bridgeSecret = process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET;

  if (!bridgeUrl || !bridgeSecret) {
    return json({
      error: "Catering payment bridge is not configured"
    }, 503);
  }

  let requestBody;

  try {
    requestBody = await request.json();
  } catch {
    return json({ error: "Invalid request body" }, 400);
  }

  const cateringOrderId = requestBody?.cateringOrderId;
  const paymentToken = requestBody?.paymentToken;

  if (
    typeof paymentToken !== "string" ||
    paymentToken.length === 0 ||
    paymentToken.length > 300
  ) {
    return json({
      error: "Payment link token required"
    }, 403);
  }

  if (
    typeof cateringOrderId !== "string" ||
    !UUID_PATTERN.test(cateringOrderId)
  ) {
    return json({
      error: "Invalid catering booking ID"
    }, 400);
  }

  // Confirm the approved booking with catering.
  let approvedOrder;

  try {
    const bridgeResponse = await fetch(
      `${bridgeUrl.replace(/\/$/, "")}/api/internal/payment-order`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bridgeSecret}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          orderId: cateringOrderId,
          paymentToken
        }),
        signal: AbortSignal.timeout(60000)
      }
    );

    if (!bridgeResponse.ok) {
      console.error("Catering bridge rejected request", {
        status: bridgeResponse.status
      });

      return json({
        error: "Catering bridge request failed",
        bridgeStatus: bridgeResponse.status
      }, 422);
    }

    approvedOrder = await bridgeResponse.json();
  } catch {
    return json({
      error: "Unable to contact catering booking server"
    }, 502);
  }

  if (
    !approvedOrder ||
    approvedOrder.orderId !== cateringOrderId ||
    approvedOrder.currency !== "JOD" ||
    typeof approvedOrder.amount !== "string" ||
    !/^\d+(?:\.\d{1,3})?$/.test(approvedOrder.amount) ||
    Number(approvedOrder.amount) <= 0
  ) {
    return json({
      error: "Invalid approved catering booking"
    }, 422);
  }

  const amount = approvedOrder.amount;
  const currency = approvedOrder.currency;

  // Production: accept positive JOD amounts with up to
  // two decimal places, or three with a trailing zero.
  const amountText = String(amount);
  const validAmount =
    /^\d{1,10}(?:\.\d{1,2}0?)?$/.test(amountText) &&
    Number(amountText) > 0 &&
    Number(amountText) <= 9999999999.99;

  if (!validAmount || currency !== "JOD") {
    return json({
      error: "Invalid production payment amount or currency"
    }, 422);
  }
    // RESTRICTED_LIVE_PAYMENT_TEST
  if (process.env.PRODUCTION_CATERING_PUBLIC_CHECKOUT_ENABLED !== "true") {
    const allowedBookingId = "5edad5df-f222-4e12-90dd-e66ce0716ce6";

    if (
      cateringOrderId !== allowedBookingId ||
      approvedOrder.orderId !== allowedBookingId ||
      currency !== "JOD" ||
      !/^1(?:\.0{1,3})?$/.test(amountText)
    ) {
      return json({
        error: "Payment is restricted to the authorized test booking"
      }, 403);
    }
  }

  const orderId = crypto.randomUUID();

  let db;

  // Check existing payments.
  try {
    db = getDatabase();

    const existing = await db.sql`
      SELECT order_id, status
      FROM production_payment_orders
      WHERE catering_order_id = ${cateringOrderId}
      LIMIT 1
    `;

    if (existing.length > 0) {
      return json({
        error: existing[0].status === "paid"
          ? "This booking is already paid"
          : "This booking already has a pending payment",
        existingOrderId: existing[0].order_id
      }, 409);
    }
  } catch (error) {
    console.error("Payment duplicate check failed:", {
      code: error?.code || "Unknown"
    });

    return json({
      error: "Unable to check existing payment"
    }, 503);
  }

  // Atomically reserve the booking BEFORE contacting the bank.
  // Never automatically delete a reservation after an uncertain response.
  try {
    const claims = await db.sql`
      INSERT INTO production_payment_session_claims (
        catering_order_id,
        payment_order_id,
        status
      )
      VALUES (
        ${cateringOrderId},
        ${orderId},
        'creating'
      )
      ON CONFLICT (catering_order_id) DO NOTHING
      RETURNING payment_order_id
    `;

    if (claims.length !== 1) {
      return json({
        error: "A payment session already exists or requires review"
      }, 409);
    }
  } catch (error) {
    console.error("Payment session reservation failed:", {
      code: error?.code || "Unknown"
    });

    return json({
      error: "Unable to reserve payment session"
    }, 503);
  }

  // Every subsequent failure must be flagged for review.
  let sessionFinalized = false;

  try {
    const response = await fetch(
      "https://merchant-order-token.bankaletihad.com/v1/payments/app2/capture-context",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: token,
          "User-Agent": "SetatByot-Production/1.0"
        },
        body: JSON.stringify({
          targetOrigins: ["https://setatbyot.com", "https://www.setatbyot.com"],
          totalAmount: amount,
          currency,
          withDecode: true
        }),
        signal: AbortSignal.timeout(20000)
      }
    );

    if (!response.ok) {
      console.error("Bank production session failed", {
        httpStatus: response.status,
        statusText: response.statusText
      });

      throw new Error(
        `Bank test session failed: HTTP ${response.status}`
      );
    }

    const data = await response.json();

    if (
      !data ||
      typeof data.token !== "string" ||
      !data.token ||
      typeof data.clientLibrary !== "string" ||
      !data.clientLibrary ||
      typeof data.clientLibraryIntegrity !== "string" ||
      !data.clientLibraryIntegrity
    ) {
      throw new Error("Incomplete bank response");
    }

    // Extract the verification key for this particular bank session.
    const capturePayload = decodeJwt(data.token);
    const sessionKey = capturePayload.flx?.jwk;

    if (
      !sessionKey ||
      sessionKey.kty !== "RSA" ||
      typeof sessionKey.kid !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionKey.kid) ||
      typeof sessionKey.n !== "string" ||
      typeof sessionKey.e !== "string"
    ) {
      throw new Error(
        "Invalid production session verification key"
      );
    }

    // Save the pending payment before returning the bank session.
    const savedOrders = await db.sql`
      INSERT INTO production_payment_orders (
        order_id,
        catering_order_id,
        amount,
        currency,
        status,
        session_kid,
        session_public_key
      )
      VALUES (
        ${orderId},
        ${cateringOrderId},
        ${amount},
        ${currency},
        'pending',
        ${sessionKey.kid},
        ${JSON.stringify(sessionKey)}::jsonb
      )
      RETURNING order_id
    `;

    if (savedOrders.length !== 1) {
      throw new Error("Pending order was not saved");
    }

    // Mark the reservation as successfully created.
    const updatedClaims = await db.sql`
      UPDATE production_payment_session_claims
      SET
        status = 'session_created',
        updated_at = NOW()
      WHERE catering_order_id = ${cateringOrderId}
        AND payment_order_id = ${orderId}
        AND status = 'creating'
      RETURNING payment_order_id
    `;

    if (updatedClaims.length !== 1) {
      throw new Error(
        "Could not finalize payment session reservation"
      );
    }

    sessionFinalized = true;

    return json({
      orderId,
      token: data.token,
      clientLibrary: data.clientLibrary,
      clientLibraryIntegrity: data.clientLibraryIntegrity
    });

  } catch (error) {
    // Preserve uncertain sessions for manual review.
    if (!sessionFinalized) {
      try {
        await db.sql`
          UPDATE production_payment_session_claims
          SET
            status = 'requires_review',
            updated_at = NOW()
          WHERE catering_order_id = ${cateringOrderId}
            AND payment_order_id = ${orderId}
            AND status = 'creating'
        `;
      } catch (reviewError) {
        console.error(
          "Could not flag payment session for review:",
          {
            code: reviewError?.code || "Unknown"
          }
        );
      }
    }

    if (error?.code === "23505") {
      return json({
        error: "This booking already has a payment session"
      }, 409);
    }

    console.error("Production session creation failed:", {
      name: error instanceof Error
        ? error.name
        : "Unknown",
      message: error instanceof Error
        ? error.message
        : "Unknown error"
    });

    return json({
      error: "Production session creation failed"
    }, 502);
  }
}

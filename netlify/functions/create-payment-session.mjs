
import { getDatabase } from "@netlify/database";
import { decodeJwt } from "jose";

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

  // Payment sandbox must never run on production
  if (context?.deploy?.context !== "deploy-preview") {
    return json({ error: "Sandbox only" }, 403);
  }

  const token = process.env.BANK_ETIHAD_SANDBOX_TOKEN;

  if (!token) {
    return json({
      error: "Sandbox token not configured"
    }, 503);
  }

  const origin = new URL(request.url).origin;

  if (request.headers.get("origin") !== origin) {
    return json({ error: "Invalid origin" }, 403);
  }

  const orderId = crypto.randomUUID();
  let amount;
  let currency;

  const bridgeUrl = process.env.CATERING_BRIDGE_URL;
  const bridgeSecret = process.env.PAYMENT_BRIDGE_SECRET;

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
  return json({ error: "Payment link token required" }, 403);
}

  if (
    typeof cateringOrderId !== "string" ||
!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cateringOrderId)  ) {
    return json({ error: "Invalid catering booking ID" }, 400);
  }

  let approvedOrder;

  try {
    const bridgeResponse = await fetch(
      `${bridgeUrl.replace(/\/$/, "")}/api/internal/payment-order`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${bridgeSecret}`,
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

  // Integration check only. Do not start a bank session yet.
  amount = approvedOrder.amount;
currency = approvedOrder.currency;


  // Temporary sandbox safety guard.
  // Do not send catering amounts to the bank yet.
if (!/^1(?:\.0{1,3})?$/.test(String(amount)) || currency !== "JOD") {
    return json({
      error: "This booking amount is not enabled for sandbox payment testing"
    }, 422);
  }


  // Never open another bank session for the same booking.
  try {
    const db = getDatabase();

    const existing = await db.sql`
      SELECT order_id, status
      FROM sandbox_payment_orders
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
    console.error("Payment duplicate check failed:", error);
    return json({
      error: "Unable to check existing payment"
    }, 503);
  }

  try {
    const response = await fetch(
      "https://merchant-order-token.baelab.net/v1/payments/capture-context",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": token,
          "User-Agent": "SetatByot-Sandbox/1.0"
        },
      body: JSON.stringify({
  targetOrigins: [origin],
  totalAmount: amount,
  currency,
  
  withDecode: true
}),
signal: AbortSignal.timeout(20000)
      }
    );
if (!response.ok) {
  console.error("Bank sandbox session failed", {
    httpStatus: response.status,
    statusText: response.statusText
  });

  return json({
    error: "Bank test session failed",
    bankStatus: response.status
  }, 502);
}
    const data = await response.json();

    if (
      !data.token ||
      !data.clientLibrary ||
      !data.clientLibraryIntegrity
    ) {
      return json({
        error: "Incomplete bank response"
      }, 502);
    }

    // Each capture context provides its own verification key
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
      return json({
        error: "Invalid sandbox session verification key"
      }, 502);
    }

    const db = getDatabase();

    // Save pending order BEFORE returning payment session
    
const savedOrders = await db.sql`
  INSERT INTO sandbox_payment_orders (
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

    return json({
      orderId,
      token: data.token,
      clientLibrary: data.clientLibrary,
      clientLibraryIntegrity: data.clientLibraryIntegrity
    });

    } catch (error) {
    if (error?.code === "23505") {
      return json({
        error: "This booking already has a payment session"
      }, 409);
    }

    console.error("Sandbox session creation failed:", {
      name: error instanceof Error
        ? error.name
        : "Unknown",
      message: error instanceof Error
        ? error.message
        : "Unknown error"
    });

    return json({
      error: "Sandbox session creation failed"
    }, 502);
  }
}

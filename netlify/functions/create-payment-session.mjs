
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
  const amount = "1.00";
  const currency = "JOD";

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
          clientReferenceInformation: {
            code: orderId
          },
          withDecode: true
        })
      }
    );

    if (!response.ok) {
      return json({
        error: "Bank test session failed"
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
        amount,
        currency,
        status,
        session_kid,
        session_public_key
      )
      VALUES (
        ${orderId},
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


import { getDeployStore } from "@netlify/blobs";
import { decodeJwt } from "jose";
export default async function handler(request, context) {
  const json = (data, status = 200) =>
    Response.json(data, {
      status,
      headers: { "Cache-Control": "no-store" }
    });

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  // Never allow this test function on the live website
  if (context?.deploy?.context !== "deploy-preview") {
  return json({ error: "Sandbox only" }, 403);
}

  const token = process.env.BANK_ETIHAD_SANDBOX_TOKEN;

  if (!token) {
    return json({ error: "Sandbox token not configured" }, 503);
  }

  const origin = new URL(request.url).origin;
  const orderId = crypto.randomUUID();

  if (request.headers.get("origin") !== origin) {
    return json({ error: "Invalid origin" }, 403);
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
  totalAmount: "1.00",
  currency: "JOD",
  clientReferenceInformation: {
    code: orderId
  },
  withDecode: true
        })
      }
    );

    if (!response.ok) {
      return json({ error: "Bank test session failed" }, 502);
    }

    const data = await response.json();

    if (!data.token || !data.clientLibrary || !data.clientLibraryIntegrity) {
      return json({ error: "Incomplete bank response" }, 502);
    }

  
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


const store = getDeployStore("payment-sandbox-sessions");


await store.setJSON(orderId, {
  status: "pending",
  amount: "1.00",
  currency: "JOD",
  captureContext: data.token,
  sessionKid: sessionKey.kid,
  sessionPublicKey: sessionKey,
  origin,
  createdAt: new Date().toISOString()
}, { onlyIfNew: true });


return json({
  orderId,
  token: data.token,
  clientLibrary: data.clientLibrary,
  clientLibraryIntegrity: data.clientLibraryIntegrity
});

} catch (error) {
  console.error("Sandbox session creation failed:", {
    name: error instanceof Error ? error.name : "Unknown",
    message: error instanceof Error ? error.message : "Unknown error"
  });

  return json({
    error: "Sandbox session creation failed"
  }, 502);
}
}
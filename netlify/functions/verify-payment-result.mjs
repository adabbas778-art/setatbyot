
import { getDeployStore } from "@netlify/blobs";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { decodeJwt } from "jose";

export default async function handler(request, context) {
  const reply = (data, status = 200) =>
    Response.json(data, {
      status,
      headers: { "Cache-Control": "no-store" }
    });

  if (request.method !== "POST") {
    return reply({ error: "Method not allowed" }, 405);
  }

  if (context?.deploy?.context !== "deploy-preview") {
    return reply({ error: "Sandbox only" }, 403);
  }

  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return reply({ error: "Invalid origin" }, 403);
  }

  try {
    const body = await request.json();
    const { orderId, resultJWT } = body;

    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(orderId) ||
      typeof resultJWT !== "string" ||
      resultJWT.length > 20000
    ) {
      return reply({ error: "Invalid request" }, 400);
    }

    const store = getDeployStore("payment-sandbox-sessions");
    const order = await store.get(orderId, {
      type: "json",
      consistency: "strong"
    });

    if (!order || order.status !== "pending") {
      return reply({ error: "Invalid or processed order" }, 409);
    }

    const header = decodeProtectedHeader(resultJWT);

    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(header.kid)
    ) {
      return reply({ error: "Invalid JWT header" }, 400);
    }

if (
  !order.sessionKid ||
  !order.sessionPublicKey ||
  header.kid !== order.sessionKid
) {
  return reply({
    error: "Payment does not belong to this checkout session",
    paymentConfirmed: false
  }, 403);
}

const jwk = order.sessionPublicKey;

if (
  jwk.kty !== "RSA" ||
  jwk.kid !== header.kid ||
  typeof jwk.n !== "string" ||
  typeof jwk.e !== "string"
) {
  return reply({
    error: "Invalid stored checkout verification key",
    paymentConfirmed: false
  }, 403);
}

    const publicKey = await importJWK(jwk, "RS256");

const { payload } = await jwtVerify(resultJWT, publicKey, {
  algorithms: ["RS256"]

});

const fieldNames = (value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value)
    : [];

const details = payload.details ?? {};
const amountDetails = details.orderInformation?.amountDetails;
const referenceCode = details.clientReferenceInformation?.code;


const sameAmount = (value, expected) =>
  value != null &&
  expected != null &&
  /^\d+(\.\d+)?$/.test(String(value)) &&
  /^\d+(\.\d+)?$/.test(String(expected)) &&
  Number(value) === Number(expected);




const processor = payload.details?.processorInformation ?? {};
const amounts = payload.details?.orderInformation?.amountDetails ?? {};

console.log("Sandbox final approval checks:", {
  authorized: payload.status === "AUTHORIZED",
  outcomeAuthorized: payload.outcome === "AUTHORIZED",
  responseCodeApproved:
    processor.responseCode === "00",
  approvalCodePresent:
    typeof processor.approvalCode === "string" &&
    processor.approvalCode.trim().length > 0,
  transactionIdPresent:
    typeof payload.id === "string" &&
    payload.id.length > 0,
  amountMatches:
    Number(amounts.authorizedAmount) === Number(order.amount) &&
    Number(amounts.totalAmount) === Number(order.amount),
  currencyMatches:
    amounts.currency === order.currency,
  
errorAbsent:
  !payload.errorInformation &&
  !payload.details?.errorInformation

});



   
const approved =
  payload.status === "AUTHORIZED" &&
  payload.outcome === "AUTHORIZED" &&
  processor.responseCode === "00" &&
  typeof processor.approvalCode === "string" &&
  processor.approvalCode.trim().length > 0 &&
  typeof payload.id === "string" &&
  payload.id.length > 0 &&
  sameAmount(amounts.authorizedAmount, order.amount) &&
  sameAmount(amounts.totalAmount, order.amount) &&
  amounts.currency === order.currency &&
  !payload.errorInformation &&
  !payload.details?.errorInformation;

if (!approved) {
  return reply({
    signatureVerified: true,
    paymentConfirmed: false,
    error: "Payment approval checks failed"
  }, 422);
}

return reply({
  signatureVerified: true,
  paymentConfirmed: false,
  message: "Bank approved the payment. Secure order binding is still required."
});


  } catch {
    return reply({
      signatureVerified: false,
      paymentConfirmed: false,
      error: "Payment result verification failed"
    }, 400);
  }
}

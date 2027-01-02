import { decodeJwt } from "jose";

export const config = {
  schedule: "0 0 1 1 *"
};

export default async function handler(request, context) {

  if (
    context?.deploy?.context !== "production" ||
    context?.deploy?.published !== true
  ) {
    console.log("TEST: Published production required");
    return;
  }

  // Automatically disable this temporary test.
  if (Date.now() >= Date.parse("2027-01-09T00:00:00Z")) {
    console.log("TEST: Temporary test expired");
    return;
  }

  if (process.env.PRODUCTION_PAYMENTS_ENABLED !== "false") {
    console.log("TEST: Production payments must remain disabled");
    return;
  }

  const token = process.env.BANK_ETIHAD_PRODUCTION_TOKEN;

  if (!token) {
    console.log("TEST FAILED: Bank token missing");
    return;
  }

  try {
    const response = await fetch(
      "https://merchant-order-token.bankaletihad.com/v1/payments/app2/capture-context",
      {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: token,
          "User-Agent": "SetatByot-Production/1.0"
        },
        body: JSON.stringify({
          targetOrigins: [
            "https://setatbyot.com",
            "https://www.setatbyot.com"
          ],
          totalAmount: "1.00",
          currency: "JOD",
          withDecode: true
        }),
        signal: AbortSignal.timeout(20000)
      }
    );

    console.log("BANK HTTP STATUS:", response.status);

    if (!response.ok) {
      console.log("TEST FAILED: Bank request rejected");
      return;
    }

    const data = await response.json();

    const hasToken =
      typeof data?.token === "string" && !!data.token;

    const hasLibrary =
      typeof data?.clientLibrary === "string" &&
      !!data.clientLibrary;

    const hasIntegrity =
      typeof data?.clientLibraryIntegrity === "string" &&
      !!data.clientLibraryIntegrity;

    console.log("SESSION TOKEN RECEIVED:", hasToken);
    console.log("CLIENT LIBRARY RECEIVED:", hasLibrary);
    console.log("INTEGRITY RECEIVED:", hasIntegrity);

    if (!hasToken || !hasLibrary || !hasIntegrity) {
      console.log("TEST FAILED: Incomplete bank response");
      return;
    }

    const payload = decodeJwt(data.token);
    const key = payload.flx?.jwk;

    const validKey =
      key?.kty === "RSA" &&
      typeof key.kid === "string" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(key.kid) &&
      typeof key.n === "string" &&
      typeof key.e === "string";

    console.log("SESSION KEY FORMAT VALID:", validKey);

    if (!validKey) {
      console.log("TEST FAILED: Invalid session key format");
      return;
    }

    console.log("TEST PASSED: BANK PRODUCTION SESSION CREATED");

  } catch (error) {
    console.log("TEST FAILED:", error.name);
  }
}
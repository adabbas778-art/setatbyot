export const config = {
  schedule: "0 0 1 1 *"
};

export default async function handler(request, context) {
  if (context?.deploy?.context !== "production") {
    console.log("TEST: Production context required");
    return;
  }

  const url = process.env.PRODUCTION_CATERING_BRIDGE_URL;
  const secret = process.env.PRODUCTION_PAYMENT_BRIDGE_SECRET;

  if (!url || !secret || secret.length < 32) {
    console.log("TEST: Invalid bridge configuration");
    return;
  }

  const expectedUrl =
    "https://setatbyot-catering-production-api.onrender.com";

  if (url.replace(/\/$/, "") !== expectedUrl) {
    console.log("TEST: Unexpected bridge URL");
    return;
  }

  try {
    const response = await fetch(
      expectedUrl + "/api/internal/payment-order",
      {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          orderId: "00000000-0000-0000-0000-000000000000",
          paymentToken: "INVALID_TEST_TOKEN"
        }),
        signal: AbortSignal.timeout(25000)
      }
    );

    const data = await response.json();

    console.log("TEST: HTTP", response.status);

    if (
      response.status === 403 &&
      data.error === "Invalid or expired payment link"
    ) {
      console.log("TEST PASSED: NETLIFY TO RENDER AUTHENTICATED");
    } else {
      console.log("TEST FAILED: Unexpected response");
    }

  } catch (error) {
    console.log("TEST FAILED:", error.name);
  }
}
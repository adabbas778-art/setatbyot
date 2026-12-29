import test from "node:test";
import assert from "node:assert/strict";

const modules = [
  "../../netlify/functions/create-production-payment-session.mjs",
  "../../netlify/functions/verify-production-payment-result.mjs",
  "../../netlify/functions/retry-production-catering-payment-sync.mjs"
];

test("Production endpoints reject GET requests", async () => {
  for (const modulePath of modules) {
    const { default: handler } = await import(modulePath);

    const response = await handler(
      new Request("https://setatbyot.com/api/payment", {
        method: "GET"
      }),
      { deploy: { context: "production" } }
    );

    assert.equal(response.status, 405);
  }
});

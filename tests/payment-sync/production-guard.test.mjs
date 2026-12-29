import test from "node:test";
import assert from "node:assert/strict";

const modules = [
  "../../production-payment-drafts/create-production-payment-session.mjs",
  "../../production-payment-drafts/verify-production-payment-result.mjs",
  "../../production-payment-drafts/retry-production-catering-payment-sync.mjs"
];

test("Production payment functions remain disabled", async () => {
  const previous = process.env.PRODUCTION_PAYMENTS_ENABLED;
  delete process.env.PRODUCTION_PAYMENTS_ENABLED;

  try {
    for (const modulePath of modules) {
      const { default: handler } = await import(modulePath);

      const response = await handler(
        new Request("https://setatbyot.com/api/payment", {
          method: "POST"
        }),
        { deploy: { context: "production" } }
      );

      assert.equal(response.status, 403);
    }
  } finally {
    if (previous !== undefined) {
      process.env.PRODUCTION_PAYMENTS_ENABLED = previous;
    }
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import handler from "../../netlify/functions/create-payment-session.mjs";

test("Reject non-POST requests", async () => {
  const request = new Request(
    "https://sandbox.example.test/.netlify/functions/create-payment-session",
    { method: "GET" }
  );

  const response = await handler(request, {
    deploy: { context: "deploy-preview" }
  });

  assert.equal(response.status, 405);
});

test("Block payment endpoint on production", async () => {
  const request = new Request(
    "https://sandbox.example.test/.netlify/functions/create-payment-session",
    { method: "POST" }
  );

  const response = await handler(request, {
    deploy: { context: "production" }
  });

  assert.equal(response.status, 403);
});

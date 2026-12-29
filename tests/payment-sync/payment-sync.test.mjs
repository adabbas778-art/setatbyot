import test from "node:test";
import assert from "node:assert/strict";

test("Only one concurrent request can claim the same booking", async () => {
  const claims = new Set();
  let bankCalls = 0;

  async function createSession(bookingId) {
    if (claims.has(bookingId)) {
      return { status: 409 };
    }

    claims.add(bookingId);
    bankCalls++;

    return { status: 200 };
  }

  const results = await Promise.all([
    createSession("booking-123"),
    createSession("booking-123")
  ]);

  assert.deepEqual(
    results.map((result) => result.status).sort(),
    [200, 409]
  );

  assert.equal(bankCalls, 1);
});

export default async function handler() {
  return Response.json(
    { error: "Production payment verification is not enabled yet" },
    {
      status: 503,
      headers: { "Cache-Control": "no-store" }
    }
  );
}

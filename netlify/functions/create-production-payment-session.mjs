export default async function handler() {
  return Response.json(
    { error: "Production payments are not enabled yet" },
    {
      status: 503,
      headers: { "Cache-Control": "no-store" }
    }
  );
}

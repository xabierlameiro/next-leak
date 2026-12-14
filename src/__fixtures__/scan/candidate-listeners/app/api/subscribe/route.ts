export function GET() {
  process.on("warning", () => {});
  return Response.json({});
}

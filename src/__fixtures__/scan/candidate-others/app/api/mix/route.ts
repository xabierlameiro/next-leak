setInterval(() => {}, 1000);

export function GET() {
  process.on("exit", () => {});
  return Response.json({});
}

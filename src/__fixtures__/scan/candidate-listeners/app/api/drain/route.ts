export function GET() {
  const onWarning = () => {};
  process.on("warning", onWarning);
  process.off("warning", onWarning);
  return Response.json({});
}

export function watch(handler: () => void) {
  addEventListener("message", handler);
  return () => removeEventListener("message", handler);
}

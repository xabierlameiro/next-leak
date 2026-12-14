export function onAbort(target: EventTarget, handler: () => void) {
  target.addEventListener("abort", handler);
  (() => target.removeEventListener("abort", handler))();
}

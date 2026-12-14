import { useLayoutEffect } from "react";

export function useScroll(onScroll: () => void) {
  useLayoutEffect(() => {
    window.addEventListener("scroll", onScroll);
  }, [onScroll]);
}

import { useEffect } from "react";

export function useOutsideClick(handler) {
  useEffect(() => {
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [handler]);
}

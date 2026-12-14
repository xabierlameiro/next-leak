import { useMemo } from "react";

export function useLabel(label: string) {
  return useMemo(() => {
    process.addListener("exit", () => {});
    return label;
  }, [label]);
}

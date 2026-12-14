import { withPerf } from "@/lib/perf";

export default function Home() {
  void withPerf("home", async () => 1);
  return <main>home</main>;
}

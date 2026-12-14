import { withPerf } from "../../../lib/perf";

export default async function Page() {
  const title = await withPerf("post", async () => "post");
  return <h1>{title}</h1>;
}

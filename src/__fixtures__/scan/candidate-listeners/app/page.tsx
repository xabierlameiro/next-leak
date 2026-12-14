import { Dropzone } from "../components/dropzone";
import { watch } from "../lib/global-listener";
import { useLabel } from "../lib/memo";
import { onAbort } from "../lib/abort";

export default function Page() {
  watch(() => {});
  onAbort(new EventTarget(), () => {});
  return <Dropzone label={useLabel("drop")} />;
}

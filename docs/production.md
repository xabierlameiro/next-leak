# A leak that only shows in production

When the growth only appears under real traffic — a pod that gets OOM-killed
after hours, a container that exits with code 137 — there is nothing to
reproduce locally. Take two heap snapshots where it happens and compare them
with `next-leak analyze`, which starts no server and sends no traffic.

## 1. Let the server write snapshots on a signal

Set this where the server starts (Dockerfile, Compose file, deployment env):

```bash
NODE_OPTIONS="--heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/snapshots"
```

`/snapshots` has to be writable and have room: a snapshot can be as large as
the heap. Writing one pauses the process and can need as much memory again as
the heap holds, so in a container sized close to its heap raise the memory
limit first, or the snapshot is what gets it killed.

For a process that dies before you can signal it, add
`--heapsnapshot-near-heap-limit=2`: Node writes snapshots on its own as the
heap approaches its limit.

## 2. Take the pair

One snapshot after warm-up, one after enough traffic that a leak would
dominate. Wait until the first file stops growing before sending the second
signal.

Docker:

```bash
docker exec <container> sh -c 'kill -USR2 $(pidof node)'   # baseline, after warm-up
# … real traffic …
docker exec <container> sh -c 'kill -USR2 $(pidof node)'   # after
docker cp <container>:/snapshots .
```

Kubernetes:

```bash
kubectl exec <pod> -- sh -c 'kill -USR2 $(pidof node)'     # baseline, after warm-up
# … real traffic …
kubectl exec <pod> -- sh -c 'kill -USR2 $(pidof node)'     # after
kubectl cp <pod>:/snapshots ./snapshots
```

Both snapshots have to come from the same process: a pod that restarted in
between gives two unrelated heaps. If the image has no `pidof`, the server is
usually process 1 (`kill -USR2 1`).

## 3. Compare them

```bash
npx next-leak analyze before.heapsnapshot after.heapsnapshot --app .
```

`--app` is the project directory of the build that is running. Owners come
from the server chunks' sourcemaps in `.next/server`, and known causes from its
`next` version. The standalone output alone is not enough, so keep
`.next/server` from the same build (a CI artifact works). Without `--app` the
findings still say where the bytes hang.

## What the result means

Two snapshots show what grew between them, not that it keeps growing. A cache
on its way to its ceiling looks the same as a leak in a pair taken too early;
a third snapshot later tells them apart.

Snapshots hold whatever was in the process: tokens, cookies, user data. Do not
attach them to public issues.

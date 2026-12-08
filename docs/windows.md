# Running next-leak from Windows

next-leak does not run on Windows itself: the measurement relies on POSIX
process control, and the CLI stops with a message that says so. Run it in a
Linux environment on the same machine instead. Both options below measure the
app as it would run on a Linux server, which is where a self-hosted Next.js
app usually runs.

## WSL2

```powershell
wsl --install
```

Then, inside the WSL shell, with Node 22 or later installed there:

```bash
cd /path/to/your/app          # a copy inside the WSL filesystem is much faster than /mnt/c
npm ci
NEXT_PRIVATE_STANDALONE=1 npx next build
npx next-leak . --quick
```

Install the dependencies inside WSL rather than reusing a `node_modules`
installed from Windows: native packages are built per platform.

## A container

```bash
docker run --rm -it -v "${PWD}:/app" -w /app node:22 bash -c \
  "npm ci && NEXT_PRIVATE_STANDALONE=1 npx next build && npx next-leak . --quick"
```

The report is written to `.next-leak/` in the app directory, so it is there on
the Windows side when the container exits.

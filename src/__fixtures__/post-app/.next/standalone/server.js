// Standalone-layout fixture whose route handlers only export POST, like a
// Next route.ts with `export async function POST`: a GET answers 405. Every
// request that reaches a handler is appended to POST_APP_LOG as one JSON line,
// so a test can read what the server saw instead of trusting the client.
import fs from "node:fs";
import http from "node:http";

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOSTNAME ?? "127.0.0.1";
const log = process.env.POST_APP_LOG;

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.local");
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const handled = url.pathname === "/api/items" || url.pathname === "/api/stream";
      if (log !== undefined && handled) {
        const seen = {
          method: req.method,
          path: url.pathname,
          contentType: req.headers["content-type"] ?? null,
          contentLength: req.headers["content-length"] ?? null,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        fs.appendFileSync(log, `${JSON.stringify(seen)}\n`);
      }
      res.setHeader("content-type", "application/json");
      if (!handled) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.setHeader("allow", "POST");
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      if (url.pathname === "/api/stream") {
        // Starts answering at once and finishes late, so an abandoning client
        // cuts the response mid-stream.
        res.write('{"chunk":1,');
        setTimeout(() => res.end('"done":true}'), 1500).unref();
        return;
      }
      res.end(JSON.stringify({ created: true }));
    });
  })
  .listen(port, hostname);

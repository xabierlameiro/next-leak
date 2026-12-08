// Stand-in for a standalone server whose only route is a handler that exports
// POST and nothing else: `/api/items` answers 405 to every other method and 400
// to a body it cannot parse, the way a Next route handler calling
// `request.json()` does.
//
// Every request it receives is appended to the file named by REQUEST_LOG, one
// JSON line each. The tests read that file rather than the client's counters:
// what the load generator believes it sent and what a server parsed off the
// socket are two things, and only the second is evidence.
import { appendFileSync } from "node:fs";
import http from "node:http";

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOSTNAME ?? "127.0.0.1";
const log = process.env.REQUEST_LOG;

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (log !== undefined) {
        appendFileSync(
          log,
          `${JSON.stringify({
            method: req.method,
            url: req.url,
            contentType: req.headers["content-type"],
            contentLength: req.headers["content-length"],
            body,
          })}\n`
        );
      }
      res.setHeader("content-type", "application/json");
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.end();
        return;
      }
      try {
        const item = JSON.parse(body);
        // Written in two parts with a pause between them, so a client that
        // hangs up after the first byte finds a response still in flight.
        res.write('{"created":');
        setTimeout(() => res.end(`${JSON.stringify(item.name ?? null)}}`), 15);
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "the body is not JSON" }));
      }
    });
  })
  .listen(port, hostname);

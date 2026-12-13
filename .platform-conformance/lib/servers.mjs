// The kit's own listeners on KIT_BIND (contract §3.1): the JWKS server (GET /jwks.json) and the OTLP/HTTP receiver
// (POST /v1/traces). Both pick a free port.
import http from "node:http";
import { decodeTraces } from "./otlp.mjs";

const MAX_BODY = 16 * 1024 * 1024;

function listen(server, bind) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bind, () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export async function startJwksServer(jwks, bind) {
  const body = JSON.stringify(jwks);
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://kit").pathname;
    if (req.method === "GET" && (path === "/jwks.json" || path === "/.well-known/jwks.json")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(body);
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":"not found"}');
  });
  const port = await listen(server, bind);
  return { port, close: () => close(server) };
}

/** Records every trace id received; waitFor(traceId, ms) resolves true once it has arrived. */
export async function startOtlpReceiver(bind, log = () => {}) {
  const seen = new Set();
  let requests = 0;
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://kit").pathname;
    if (req.method !== "POST" || path !== "/v1/traces") {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end("{}");
    }
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      requests += 1;
      const type = req.headers["content-type"] || "";
      const isJson = type.toLowerCase().startsWith("application/json");
      try {
        if (size > MAX_BODY) throw new Error("body too large");
        for (const id of decodeTraces(Buffer.concat(chunks), type, req.headers["content-encoding"])) seen.add(id);
        res.writeHead(200, { "content-type": isJson ? "application/json" : "application/x-protobuf" });
        res.end(isJson ? "{}" : "");
      } catch (e) {
        log(`otlp receiver: rejected a /v1/traces body (${e.message})`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":"bad request"}');
      }
    });
  });
  const port = await listen(server, bind);
  return {
    port,
    seen,
    get requests() {
      return requests;
    },
    async waitFor(traceId, ms) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (seen.has(traceId)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return seen.has(traceId);
    },
    close: () => close(server),
  };
}

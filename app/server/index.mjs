import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleSkillApi } from "./skill_store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "../dist");
const PORT = Number(process.env.PORT || 5178);
const HOST = process.env.HOST || "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jar": "application/java-archive",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

async function handleLlmProxy(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }
  const target = req.headers["x-target-url"];
  if (typeof target !== "string" || !/^https?:\/\//i.test(target)) {
    res.statusCode = 400;
    res.end("Missing or invalid x-target-url header");
    return;
  }
  const abortCtrl = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abortCtrl.abort();
  });
  try {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);
    const forwardHeaders = {
      "content-type": String(req.headers["content-type"] || "application/json"),
    };
    if (typeof req.headers.authorization === "string") {
      forwardHeaders.authorization = req.headers.authorization;
    }
    if (typeof req.headers["x-api-key"] === "string") {
      forwardHeaders["x-api-key"] = req.headers["x-api-key"];
    }
    const upstream = await fetch(target, {
      method: "POST",
      headers: forwardHeaders,
      body,
      signal: abortCtrl.signal,
    });
    res.statusCode = upstream.status;
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("content-type", ct);
    res.setHeader("cache-control", "no-cache");

    if (upstream.body) {
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } else {
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      res.end(respBuf);
    }
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.end(`Proxy error: ${String(err)}`);
    } else {
      res.end();
    }
  }
}

function serveStatic(req, res) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  let rel = decodeURIComponent(urlObj.pathname);
  if (rel === "/") rel = "/index.html";
  const fp = path.resolve(DIST_DIR, "." + rel);
  if (!fp.startsWith(DIST_DIR)) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }
  const targetFile = fs.existsSync(fp) && fs.statSync(fp).isFile()
    ? fp
    : path.join(DIST_DIR, "index.html");
  if (!fs.existsSync(targetFile)) {
    res.statusCode = 404;
    res.end("dist/ not built yet. Run `npm run build` first.");
    return;
  }
  const ext = path.extname(targetFile).toLowerCase();
  res.statusCode = 200;
  res.setHeader("content-type", MIME[ext] || "application/octet-stream");
  fs.createReadStream(targetFile).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "").split("?")[0];
  if (urlPath === "/_llm_proxy") {
    await handleLlmProxy(req, res);
    return;
  }
  if (urlPath.startsWith("/api/skills")) {
    await handleSkillApi(req, res);
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`[Game Copilot Server] http://${HOST}:${PORT} (static dist + /_llm_proxy + /api/skills)`);
});

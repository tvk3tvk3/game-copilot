import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
// @ts-ignore shared zero-dep ESM middleware
import { handleSkillApi } from "./server/skill_store.mjs";

const MEDIA_DIR = path.resolve(__dirname, "../docs/media");
const VENV_PY = process.env.PYTHON_BIN || "python3";

function localBackendPlugin(): Plugin {
  return {
    name: "local-backend-proxy-and-skills",
    configureServer(server) {
      server.middlewares.use("/_dev/save_gif", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            filename: string;
            fps?: number;
            frames: string[];
          };
          const safeName = path.basename(payload.filename || "demo.gif").replace(/[^a-zA-Z0-9._-]/g, "_");
          fs.mkdirSync(MEDIA_DIR, { recursive: true });
          const tmpDir = path.join("/tmp", `gc_gif_${Date.now()}`);
          fs.mkdirSync(tmpDir, { recursive: true });
          payload.frames.forEach((b64, idx) => {
            fs.writeFileSync(
              path.join(tmpDir, `${String(idx).padStart(4, "0")}.jpg`),
              Buffer.from(b64, "base64"),
            );
          });
          const outPath = path.join(MEDIA_DIR, safeName);
          const durationMs = Math.round(1000 / Math.max(4, Math.min(15, payload.fps || 8)));
          const pyCode = `
import glob, sys
from PIL import Image
files = sorted(glob.glob(sys.argv[1] + "/*.jpg"))
imgs = [Image.open(f).convert("RGB").quantize(colors=128, method=Image.Quantize.MEDIANCUT) for f in files]
imgs[0].save(sys.argv[2], save_all=True, append_images=imgs[1:], duration=int(sys.argv[3]), loop=0, optimize=True)
print(len(imgs))
`;
          await new Promise<void>((resolve, reject) => {
            execFile(VENV_PY, ["-c", pyCode, tmpDir, outPath, String(durationMs)], (err) => {
              fs.rmSync(tmpDir, { recursive: true, force: true });
              if (err) reject(err);
              else resolve();
            });
          });
          const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, path: outPath, sizeKB, frames: payload.frames.length }));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      });
      server.middlewares.use((req, res, next) => {
        if ((req.url || "").startsWith("/api/skills")) {
          void handleSkillApi(req, res);
          return;
        }
        next();
      });
      server.middlewares.use("/_llm_proxy", async (req, res) => {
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
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = Buffer.concat(chunks);
          const forwardHeaders: Record<string, string> = {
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
      });
    },
  };
}

export default defineConfig({
  plugins: [localBackendPlugin()],
});

import http from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_PORT = Number(process.env.WEB_PORT ?? 8790);

const PUBLIC_DIR = resolve(fileURLToPath(new URL("../public", import.meta.url)));

const BROWSER_MODULE = fileURLToPath(
  import.meta.resolve("@drop-control/partner/browser"),
);

const VENDOR_FILES: Record<string, string> = {
  "/vendor/drop-control-browser.js": BROWSER_MODULE,
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function resolveFile(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  if (Object.hasOwn(VENDOR_FILES, decoded)) return VENDOR_FILES[decoded];
  const target = resolve(PUBLIC_DIR, `.${decoded}`);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + sep)) {
    return null;
  }
  if (isFile(target)) return target;
  if (isFile(resolve(target, "index.html"))) return resolve(target, "index.html");
  if (isFile(`${target}.html`)) return `${target}.html`;
  return null;
}

export function createStaticServer(): http.Server {
  return http.createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("method not allowed");
      return;
    }
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${WEB_PORT}`);
    const file = resolveFile(url.pathname);
    if (file === null) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
      return;
    }
    response.writeHead(200, {
      "content-type":
        CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(file).pipe(response);
  });
}

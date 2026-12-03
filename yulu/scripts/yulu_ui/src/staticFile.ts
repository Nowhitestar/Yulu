import { createReadStream, statSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { Readable } from "node:stream";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".mjs":  "application/javascript; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2":"font/woff2",
  ".woff": "font/woff",
  ".ico":  "image/x-icon",
  ".map":  "application/json; charset=utf-8",
};

function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * The byte range a `Range` header asks for, clamped to the file: `null` for
 * the whole file (no header, or one this server does not serve partially),
 * `"unsatisfiable"` when it starts past the end. Media players depend on an
 * exact answer: a `Content-Length` larger than the bytes sent stalls them.
 */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  // Several ranges, or another unit: send the whole file, which is allowed.
  if (!match || (!match[1] && !match[2])) return null;
  if (size <= 0) return "unsatisfiable";
  if (!match[1]) {
    // `bytes=-N`: the last N bytes.
    const suffix = Number(match[2]);
    if (suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/**
 * Serve a single file from disk, optionally under a fixed name (used for
 * SPA fallback where the request URL doesn't map to a file). Supports HTTP
 * Range so the audio file routes can keep using the same helper.
 */
export function serveStaticFile(req: Request, baseDir: string, fixedName?: string): Response {
  const url = new URL(req.url);
  const rel = fixedName ?? decodeURIComponent(url.pathname.replace(/^\/(?:assets\/)?/, ""));
  // Guard against ../ traversal
  if (rel.includes("..")) return new Response("forbidden", { status: 403 });
  const path = join(baseDir, rel);
  if (!existsSync(path)) return new Response("not found", { status: 404 });
  const stat = statSync(path);
  if (!stat.isFile()) return new Response("not found", { status: 404 });

  const type = mimeFor(path);
  const range = parseByteRange(req.headers.get("range"), stat.size);
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${stat.size}`, "Accept-Ranges": "bytes" },
    });
  }
  if (!range) {
    const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(stat.size),
        "Content-Type":   type,
        "Accept-Ranges":  "bytes",
        // hash-named asset chunks are immutable; index.html should not be cached this long
        "Cache-Control":  fixedName === "index.html" ? "no-cache" : "public, max-age=31536000, immutable",
      },
    });
  }
  const { start, end } = range;
  const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream;
  return new Response(body, {
    status: 206,
    headers: {
      "Content-Range":  `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges":  "bytes",
      "Content-Length": String(end - start + 1),
      "Content-Type":   type,
    },
  });
}

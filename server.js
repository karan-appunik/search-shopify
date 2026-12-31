"use strict";

// =========================================================
// DEVELOPER DASHBOARD SERVER
// =========================================================
//
// A small, dependency-free Node HTTP server (Node's built-in
// `http` and `fetch` only — no npm install required to run
// this). It exists so the app creator can inspect application
// data without going through Shopify OAuth/App Bridge, which
// the embedded Admin app requires.
//
// Runs locally or on Render. Configuration comes only from
// environment variables (no .env files). Secrets are only ever used
// server-side, in the proxy routes below — the browser never
// sees them.
//
// Security (it shows every shop's data):
//   - login always required (refuses to start without one)
//   - repeated wrong logins from one IP are blocked for a while
//   - Search Debugger calls (each one is a paid AI call) are
//     rate limited
//   - security headers, no caching, no search-engine indexing
//   - read-only, except the Blog tab: only /dev-api/blog/* may
//     save (POST/PUT/DELETE), only from this dashboard's own page
//     (same-origin check), with a size limit on what is sent
// =========================================================

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Render sets RENDER=true in every service.
const ON_RENDER = Boolean(process.env.RENDER);

const PORT = Number(
  process.env.DEV_DASHBOARD_PORT ||
    (ON_RENDER ? process.env.PORT : "") ||
    3001
);

// Locally: loopback only. On Render the platform's proxy must
// reach the process, so it listens on all interfaces.
const HOST = process.env.DEV_DASHBOARD_HOST || (ON_RENDER ? "0.0.0.0" : "127.0.0.1");

// Required HTTP Basic Auth. The dashboard shows every shop's
// data, so it refuses to start without a password.
const DASHBOARD_USER = process.env.DEV_DASHBOARD_USER || "admin";
const DASHBOARD_PASSWORD = process.env.DEV_DASHBOARD_PASSWORD || "";
const MIN_PASSWORD_LENGTH = 12;

function refuseToStart(message) {
  console.error(`[DEV DASHBOARD] Refusing to start: ${message}`);
  process.exit(1);
}

if (DASHBOARD_PASSWORD.length < MIN_PASSWORD_LENGTH) {
  refuseToStart(
    `DEV_DASHBOARD_PASSWORD must be set (at least ${MIN_PASSWORD_LENGTH} characters).\n` +
      '  PowerShell: $env:DEV_DASHBOARD_PASSWORD="<long password>"; node server.js\n' +
      "  Render: add DEV_DASHBOARD_PASSWORD (and optionally DEV_DASHBOARD_USER) under Environment."
  );
}

const PUBLIC_DIR = path.join(__dirname, "public");

// =========================================================
// BACKEND CONFIG
// =========================================================
//
// Environment variables only (Render's Environment settings, or
// set in your shell): BACKEND_URL, INTERNAL_API_SECRET. No .env
// file is ever read. Locally BACKEND_URL defaults to the
// backend on localhost:5000.
// =========================================================

const BACKEND_URL = String(
  process.env.BACKEND_URL || "http://localhost:5000"
).replace(/\/+$/, "");

const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

if (ON_RENDER && !process.env.BACKEND_URL) {
  refuseToStart("BACKEND_URL must be set on Render (e.g. https://<backend>.onrender.com).");
}

if (ON_RENDER && !/^https:\/\//.test(BACKEND_URL)) {
  refuseToStart("BACKEND_URL must use https:// on Render.");
}

if (!INTERNAL_API_SECRET) {
  if (ON_RENDER) {
    refuseToStart("INTERNAL_API_SECRET must be set on Render (same value as the backend).");
  }

  console.warn(
    "[DEV DASHBOARD] INTERNAL_API_SECRET is not set — " +
      "status/products/goal proxy calls will fail until it is set."
  );
}

// =========================================================
// CLIENT IP
// =========================================================
//
// On Render the real client IP is the first X-Forwarded-For
// entry (set by Render's proxy). Locally the header is ignored,
// since anyone could send it.
// =========================================================

function clientIp(req) {
  if (ON_RENDER) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();

    if (forwarded) {
      return forwarded;
    }
  }

  return req.socket.remoteAddress || "unknown";
}

// =========================================================
// RATE LIMITS (in memory)
// =========================================================

const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

const SEARCH_MAX_PER_MINUTE = 20;

// ip -> { failures, firstFailureAt, blockedUntil }
const loginAttempts = new Map();

// ip -> [timestamps of recent searches]
const searchTimes = new Map();

function loginBlockedFor(ip) {
  const entry = loginAttempts.get(ip);

  if (entry?.blockedUntil && entry.blockedUntil > Date.now()) {
    return Math.ceil((entry.blockedUntil - Date.now()) / 1000);
  }

  return 0;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  let entry = loginAttempts.get(ip);

  if (!entry || now - entry.firstFailureAt > LOGIN_WINDOW_MS) {
    entry = { failures: 0, firstFailureAt: now, blockedUntil: 0 };
  }

  entry.failures += 1;

  if (entry.failures >= LOGIN_MAX_FAILURES) {
    entry.blockedUntil = now + LOGIN_BLOCK_MS;
    console.warn(`[DEV DASHBOARD] Blocked ${ip} for ${LOGIN_BLOCK_MS / 60000} minutes after ${entry.failures} failed logins`);
  }

  loginAttempts.set(ip, entry);
}

function searchAllowed(ip) {
  const now = Date.now();
  const recent = (searchTimes.get(ip) || []).filter((time) => now - time < 60 * 1000);

  if (recent.length >= SEARCH_MAX_PER_MINUTE) {
    searchTimes.set(ip, recent);
    return false;
  }

  recent.push(now);
  searchTimes.set(ip, recent);
  return true;
}

// Keep the maps small.
setInterval(() => {
  const now = Date.now();

  for (const [ip, entry] of loginAttempts) {
    if (entry.blockedUntil < now && now - entry.firstFailureAt > LOGIN_WINDOW_MS) {
      loginAttempts.delete(ip);
    }
  }

  for (const [ip, times] of searchTimes) {
    if (!times.some((time) => now - time < 60 * 1000)) {
      searchTimes.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref();

// =========================================================
// SECURITY HEADERS (every response)
// =========================================================

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' https: data: blob:; script-src 'self'; style-src 'self'; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

if (ON_RENDER) {
  SECURITY_HEADERS["Strict-Transport-Security"] = "max-age=31536000";
}

function send(res, status, headers, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);

  send(res, status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body)
  }, body);
}

// =========================================================
// BACKEND PROXY
// =========================================================

async function callBackendInternal(pathAndQuery, { method = "GET", body, rawBody, rawType } = {}) {
  const url = `${BACKEND_URL}${pathAndQuery}`;

  const headers = {
    Accept: "application/json",
    "x-internal-api-secret": INTERNAL_API_SECRET
  };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  // Image upload: the file's own bytes, unchanged.
  if (rawBody !== undefined) {
    headers["Content-Type"] = rawType;
  }

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
      // a sleeping free Render backend can take ~60 s to wake
      signal: AbortSignal.timeout(90 * 1000)
    });

    const text = await response.text();
    let data;

    try {
      data = JSON.parse(text);
    } catch {
      data = { success: false, message: "Invalid backend response" };
    }

    return { status: response.status, data };
  } catch (error) {
    return {
      status: 502,
      data: { success: false, message: `Backend unreachable at ${BACKEND_URL}` }
    };
  }
}

// =========================================================
// STATIC FILE SERVING
// =========================================================

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".png": "image/png"
};

function serveStatic(req, res, pathname) {
  const safePath = pathname === "/" ? "/index.html" : pathname;

  // Prevent path traversal outside the public/ directory.
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    send(res, 403, { "Content-Type": "text/plain" }, "Forbidden");
    return;
  }

  fs.readFile(resolved, (error, content) => {
    if (error) {
      send(res, 404, { "Content-Type": "text/plain" }, "Not found");
      return;
    }

    const ext = path.extname(resolved);

    send(res, 200, { "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream" }, content);
  });
}

// =========================================================
// LOGIN (required)
// =========================================================

// Hash both sides so comparisons are constant-time and
// length-independent.
function safeEqual(a, b) {
  const hash = (value) => crypto.createHash("sha256").update(String(value)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

/*
 * "none"  = no credentials sent (first visit; not a failure)
 * "ok"    = correct username and password
 * "wrong" = credentials sent but wrong (counts as a failure)
 */
function checkLogin(req) {
  const header = req.headers.authorization || "";

  if (!header.startsWith("Basic ")) {
    return "none";
  }

  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const separator = decoded.indexOf(":");

  if (separator === -1) {
    return "wrong";
  }

  const user = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);

  // Evaluate both, so a wrong username takes as long as a wrong
  // password.
  const userOk = safeEqual(user, DASHBOARD_USER);
  const passwordOk = safeEqual(password, DASHBOARD_PASSWORD);

  return userOk && passwordOk ? "ok" : "wrong";
}

// =========================================================
// ROUTES
// =========================================================

async function handle(req, res) {
  const url = new URL(req.url, "http://dashboard.local");

  const isRead = req.method === "GET" || req.method === "HEAD";
  const isBlogWrite = ["POST", "PUT", "DELETE"].includes(req.method) && url.pathname.startsWith("/dev-api/blog/");

  // Read-only tool, except saving blog posts.
  if (!isRead && !isBlogWrite) {
    send(res, 405, { "Content-Type": "text/plain", Allow: "GET, HEAD" }, "Method not allowed");
    return;
  }

  // Uptime checks: no login, no data.
  if (url.pathname === "/healthz") {
    send(res, 200, { "Content-Type": "text/plain" }, "ok");
    return;
  }

  if (url.pathname === "/robots.txt") {
    send(res, 200, { "Content-Type": "text/plain" }, "User-agent: *\nDisallow: /\n");
    return;
  }

  const ip = clientIp(req);
  const blockedSeconds = loginBlockedFor(ip);

  if (blockedSeconds) {
    send(res, 429, { "Content-Type": "text/plain", "Retry-After": String(blockedSeconds) },
      `Too many failed logins. Try again in ${Math.ceil(blockedSeconds / 60)} minute(s).`);
    return;
  }

  const login = checkLogin(req);

  if (login !== "ok") {
    if (login === "wrong") {
      recordLoginFailure(ip);
    }

    send(res, 401, {
      "WWW-Authenticate": 'Basic realm="Developer Dashboard", charset="UTF-8"',
      "Content-Type": "text/plain"
    }, "Authentication required");
    return;
  }

  // A successful login clears earlier failures.
  loginAttempts.delete(ip);

  if (url.pathname.startsWith("/dev-api/blog/")) {
    return handleBlog(req, res, url, isBlogWrite);
  }

  if (url.pathname === "/dev-api/status") {
    const shop = url.searchParams.get("shop");

    // The backend serves shop detail and the cross-shop global
    // overview from two separate routes; this dashboard is the
    // one legitimate caller of /global (gated by the secret).
    const result = shop
      ? await callBackendInternal(`/api/internal/status?shop=${encodeURIComponent(shop)}`)
      : await callBackendInternal("/api/internal/status/global");

    return sendJson(res, result.status, result.data);
  }

  if (url.pathname === "/dev-api/products") {
    const params = new URLSearchParams();

    for (const key of ["shop", "page", "limit", "search"]) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }

    const result = await callBackendInternal(`/api/internal/goal/products?${params.toString()}`);
    return sendJson(res, result.status, result.data);
  }

  if (url.pathname === "/dev-api/goal") {
    const shop = url.searchParams.get("shop") || "";
    const result = await callBackendInternal(`/api/internal/goal?shop=${encodeURIComponent(shop)}`);
    return sendJson(res, result.status, result.data);
  }

  if (url.pathname === "/dev-api/search") {
    // Each search can be a paid AI call.
    if (!searchAllowed(ip)) {
      return sendJson(res, 429, {
        success: false,
        message: `Search limit reached (${SEARCH_MAX_PER_MINUTE} per minute). Please wait a moment.`
      });
    }

    const shop = url.searchParams.get("shop") || "";
    const q = String(url.searchParams.get("q") || "").slice(0, 200);
    const mode = url.searchParams.get("mode") === "preview" ? "preview" : "final";
    const params = new URLSearchParams({ shop, q, mode });

    const result = await callBackendInternal(`/api/ai-search/search?${params.toString()}`);
    return sendJson(res, result.status, result.data);
  }

  if (url.pathname.startsWith("/dev-api/")) {
    return sendJson(res, 404, { success: false, message: "Unknown dev-api route" });
  }

  return serveStatic(req, res, url.pathname);
}

// =========================================================
// BLOG (the only part of the dashboard that saves data)
// =========================================================
//
// Writes are accepted only from this dashboard's own page: the
// browser's Origin / Sec-Fetch-Site headers must say so, which
// stops another website from making a logged-in browser save or
// delete posts. Bodies are JSON and size-limited.
// =========================================================

const BLOG_BODY_LIMIT = 1024 * 1024;

// Cover image uploads only: the image itself is at most 1 MB and is
// sent as raw bytes (no base64), so the limit is the same 1 MB.
const BLOG_IMAGE_LIMIT = 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

function sameOrigin(req) {
  const fetchSite = req.headers["sec-fetch-site"];

  if (fetchSite) {
    return fetchSite === "same-origin";
  }

  const origin = req.headers.origin;

  if (!origin) {
    return false;
  }

  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;

      if (size > limit) {
        reject(Object.assign(new Error("Too large"), { status: 413 }));
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });

    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req, BLOG_BODY_LIMIT);

  try {
    return raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}

const POST_ID = /^[a-f0-9]{24}$/;

async function handleBlog(req, res, url, isWrite) {
  const parts = url.pathname.split("/").filter(Boolean); // dev-api, blog, ...
  const [, , resource, id] = parts;

  let body;
  let imageBytes;
  const isImageUpload = resource === "images" && !id && req.method === "POST";

  if (isWrite) {
    if (!sameOrigin(req)) {
      return sendJson(res, 403, { success: false, message: "Blog changes are only allowed from the dashboard page." });
    }

    if (isImageUpload) {
      // Larger limit than JSON posts, for this route only. The backend
      // still checks the real file type and size.
      const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();

      if (!IMAGE_TYPES.includes(type)) {
        return sendJson(res, 415, { success: false, message: "Only PNG, JPG or WebP images are allowed." });
      }

      const declared = Number(req.headers["content-length"]);

      if (declared > BLOG_IMAGE_LIMIT) {
        return sendJson(res, 413, { success: false, message: "Image is larger than 1 MB." });
      }

      try {
        imageBytes = await readBody(req, BLOG_IMAGE_LIMIT);
      } catch (error) {
        return sendJson(res, error.status || 400, { success: false, message: "Image is larger than 1 MB." });
      }
    } else if (req.method !== "DELETE") {
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
        return sendJson(res, 415, { success: false, message: "Send JSON." });
      }

      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, error.status || 400, { success: false, message: error.message });
      }
    }
  }

  let target = null;

  if (isImageUpload) {
    target = {
      path: "/api/internal/blog/images",
      method: "POST",
      rawBody: imageBytes,
      rawType: String(req.headers["content-type"]).split(";")[0].trim().toLowerCase()
    };
  } else if (resource === "images" && POST_ID.test(id || "") && parts.length === 4 && req.method === "DELETE") {
    target = { path: `/api/internal/blog/images/${id}`, method: "DELETE" };
  } else if (resource === "categories" && !id && req.method === "GET") {
    target = { path: "/api/internal/blog/categories" };
  } else if (resource === "preview" && !id && req.method === "POST") {
    target = { path: "/api/internal/blog/preview", method: "POST", body };
  } else if (resource === "posts" && !id) {
    if (req.method === "GET") {
      const params = new URLSearchParams({ status: "all", page: url.searchParams.get("page") || "1", limit: "50" });
      target = { path: `/api/internal/blog/posts?${params.toString()}` };
    } else if (req.method === "POST") {
      target = { path: "/api/internal/blog/posts", method: "POST", body };
    }
  } else if (resource === "posts" && POST_ID.test(id || "") && parts.length === 4) {
    if (req.method === "GET") target = { path: `/api/internal/blog/posts/${id}` };
    if (req.method === "PUT") target = { path: `/api/internal/blog/posts/${id}`, method: "PUT", body };
    if (req.method === "DELETE") target = { path: `/api/internal/blog/posts/${id}`, method: "DELETE" };
  }

  if (!target) {
    return sendJson(res, 404, { success: false, message: "Unknown blog route" });
  }

  const result = await callBackendInternal(target.path, {
    method: target.method,
    body: target.body,
    rawBody: target.rawBody,
    rawType: target.rawType
  });
  return sendJson(res, result.status, result.data);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    // Log the detail, never send it to the browser.
    console.error("[DEV DASHBOARD] Request failed:", error);

    if (!res.headersSent) {
      sendJson(res, 500, { success: false, message: "Internal error" });
    } else {
      res.end();
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[DEV DASHBOARD] Serving on http://${HOST}:${PORT} (login required, user "${DASHBOARD_USER}")`);
  console.log(`[DEV DASHBOARD] Proxying to backend at ${BACKEND_URL}`);
});

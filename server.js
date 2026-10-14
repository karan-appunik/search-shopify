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
// Runs locally or on Render. Configuration comes from
// environment variables; locally it falls back to the backend's
// own .env file next to this repo. Secrets are only ever used
// server-side, in the proxy routes below — the browser never
// sees them.
//
// Security (it shows every shop's data):
//   - login always required (refuses to start without one)
//   - repeated wrong logins from one IP are blocked for a while
//   - Search Debugger calls (each one is a paid AI call) are
//     rate limited
//   - security headers, no caching, no search-engine indexing
//   - read-only: only GET/HEAD, and every /dev-api/* route only
//     reads from the backend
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
// 1. Environment variables (Render, or set in your shell):
//      BACKEND_URL, INTERNAL_API_SECRET
// 2. Local fallback: the backend repo's .env next to this one
//    (`backend/` or `search-BE/`; BACKEND_ENV_PATH overrides),
//    reaching the local backend on its own PORT.
// =========================================================

const BACKEND_ENV_CANDIDATES = [
  process.env.BACKEND_ENV_PATH,
  path.join(__dirname, "..", "backend", ".env"),
  path.join(__dirname, "..", "search-BE", ".env")
].filter(Boolean);

const BACKEND_ENV_PATH =
  BACKEND_ENV_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ||
  BACKEND_ENV_CANDIDATES[0];

function loadBackendEnv(envPath) {
  const env = {};

  if (!envPath || !fs.existsSync(envPath)) {
    return env;
  }

  const text = fs.readFileSync(envPath, "utf8");

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const eq = trimmed.indexOf("=");

    if (eq === -1) {
      continue;
    }

    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();

    if (key) {
      env[key] = value;
    }
  }

  return env;
}

const backendEnv = ON_RENDER ? {} : loadBackendEnv(BACKEND_ENV_PATH);

const BACKEND_URL = String(
  process.env.BACKEND_URL ||
    `http://localhost:${backendEnv.PORT || 5000}`
).replace(/\/+$/, "");

const INTERNAL_API_SECRET =
  process.env.INTERNAL_API_SECRET || backendEnv.INTERNAL_API_SECRET || "";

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
    `[DEV DASHBOARD] INTERNAL_API_SECRET was not found (environment or ${BACKEND_ENV_PATH}) — ` +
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
    "default-src 'self'; img-src 'self' https: data:; script-src 'self'; style-src 'self'; " +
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

async function callBackendInternal(pathAndQuery) {
  const url = `${BACKEND_URL}${pathAndQuery}`;

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "x-internal-api-secret": INTERNAL_API_SECRET
      },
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
  ".json": "application/json"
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

  // Read-only tool.
  if (req.method !== "GET" && req.method !== "HEAD") {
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

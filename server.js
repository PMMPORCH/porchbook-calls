// Porchbook call server.
// - Rings members and passes call setup messages (never sees call audio/video or keys)
// - Keeps the "who's online" list
// - Hands each member the STUN/TURN settings (so TURN passwords aren't in the site's code)
// - Serves the widget at /porchbook-calls.js so the Porchbook site needs one <script> tag
//
// Env vars (set these on Render or wherever you host it):
//   PORT              set automatically by most hosts
//   ALLOWED_ORIGINS   comma list, default "https://pmmporchbook.grok.me"
//   TURN_URLS         comma list, e.g. "turn:global.relay.metered.ca:80,turns:global.relay.metered.ca:443?transport=tcp"
//   TURN_USERNAME     from your TURN provider
//   TURN_CREDENTIAL   from your TURN provider

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

// Call passes: Porchbook signs a short pass for each signed-in member (account handle, shown name, expiry).
// This server checks it with Porchbook's public key, so only real members can join, each as themselves.
const PORCHBOOK = (process.env.PORCHBOOK_URL || "https://porchbook.vercel.app").replace(/\/+$/, "");
let passKey = null;
let passKeyAt = 0;
async function publicKey() {
  if (passKey && Date.now() - passKeyAt < 3600_000) return passKey;
  try {
    const res = await fetch(`${PORCHBOOK}/api/call-key`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`key ${res.status}`);
    passKey = crypto.createPublicKey(await res.text());
    passKeyAt = Date.now();
  } catch (error) {
    console.error("[pass] couldn't fetch Porchbook's key:", error.message);
    if (!passKey) return null; // keep using the last good key if Porchbook is briefly away
  }
  return passKey;
}
async function readPass(pass) {
  if (typeof pass !== "string" || pass.length > 2000) return null;
  const [body, sig] = pass.split(".");
  if (!body || !sig) return null;
  const key = await publicKey();
  if (!key) return null;
  try {
    if (!crypto.verify(null, Buffer.from(body), key, Buffer.from(sig, "base64url"))) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof p.h !== "string" || p.h.length < 2 || !(Number(p.e) > Date.now())) return null;
    return { h: p.h.slice(0, 30).toLowerCase(), l: typeof p.l === "string" ? p.l.slice(0, 60) : "" };
  } catch {
    return null;
  }
}

const PORT = process.env.PORT || 8080;
// porchbook.vercel.app is always allowed: it is the live Porchbook site.
const ALLOWED_ORIGINS = ["https://porchbook.vercel.app", ...(process.env.ALLOWED_ORIGINS || "https://pmmporchbook.grok.me")
  .split(",").map((s) => s.trim()).filter(Boolean)];

const ICE_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
if (process.env.TURN_URLS) {
  ICE_SERVERS.push({
    urls: process.env.TURN_URLS.split(",").map((s) => s.trim()),
    username: process.env.TURN_USERNAME,
    credential: process.env.TURN_CREDENTIAL,
  });
}

// Works whether the widget sits next to server.js or inside a "public" folder.
const WIDGET_PATH = [path.join(__dirname, "porchbook-calls.js"), path.join(__dirname, "public", "porchbook-calls.js")]
  .find((p) => fs.existsSync(p)) || path.join(__dirname, "porchbook-calls.js");
const users = new Map(); // handle (lowercase) -> socket
const FORWARD = new Set(["ring", "accept", "decline", "busy", "offer", "answer", "ice", "hangup"]);

const originOk = (origin) =>
  !origin || ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(origin) ||
  /^https?:\/\/localhost(:\d+)?$/.test(origin) || /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);

const { handleFmProcess, fmStatus } = require("./audio-worker");

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url.startsWith("/fm/process")) {
    return handleFmProcess(req, res);
  }
  if (req.url.startsWith("/fm/status")) {
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    return res.end(JSON.stringify(fmStatus()));
  }
  if (req.method === "POST" && req.url.startsWith("/relay")) {
    handleRelay(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    return;
  }
  if (req.url.startsWith("/porchbook-calls.js")) {
    fs.readFile(WIDGET_PATH, (err, data) => {
      if (err) { res.writeHead(500); return res.end("widget missing"); }
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=300",
      });
      res.end(data);
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Porchbook call server is running");
});

const wss = new WebSocketServer({
  server,
  verifyClient: ({ origin }) => originOk(origin),
  maxPayload: 64 * 1024,
});

function broadcastPresence() {
  const online = [...users.values()].map((ws) => ({ id: ws.userId, name: ws.displayName }));
  const msg = JSON.stringify({ type: "presence", online });
  for (const ws of users.values()) ws.send(msg);
}

// Short, non-identifying description of a connection for the logs, so we can
// tell which device is holding a handle (phone model/browser + network).
function describe(req) {
  const ua = String(req.headers["user-agent"] || "").replace(/\s+/g, " ");
  const device = (ua.match(/\(([^)]*)\)/) || [, ""])[1].split(";").slice(0, 3).join(";").trim();
  const browser = (ua.match(/(Chrome|Firefox|Safari|SamsungBrowser|wv)\/?[\d.]*/) || [""])[0];
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const net = ip.includes(".") ? ip.split(".").slice(0, 2).join(".") + ".x.x" : ip.slice(0, 9) + "…";
  const origin = String(req.headers.origin || "no-origin");
  return `${device} | ${browser} | ${net} | ${origin}`;
}

async function handleMessage(ws, msg) {
    if (msg.type === "register") {
      if (ws.replaced) return;
      // Only a signed pass from Porchbook gets in, and only as the account it names.
      const pass = await readPass(msg.pass);
      if (!pass) { ws.send(JSON.stringify({ type: "register-error", reason: "Sign in to Porchbook to use calls" })); return; }
      if (ws.replaced || ws.readyState !== ws.OPEN) return;
      const name = pass.h;
      const id = name;
      const shown = pass.l.trim().replace(/\s+/g, " ") || String(msg.label || "").trim().replace(/\s+/g, " ").slice(0, 60) || name;
      const existing = users.get(id);
      const short = id.slice(0, 6) + "…";
      if (existing && existing !== ws && existing.readyState === existing.OPEN) {
        // The newest screen wins: tell the old one to step aside, then close it.
        // (Porchbook handles are account ids, so this is the same member on
        // another screen, not a stranger taking a name.)
        console.log(`[line] ${short} moved to: ${ws.about} | was on: ${existing.about}`);
        existing.replaced = true;
        try { existing.send(JSON.stringify({ type: "replaced" })); } catch {}
        users.delete(id);
        try { existing.close(4000, "replaced"); } catch {}
      } else {
        console.log(`[line] ${short} joined from: ${ws.about}`);
      }
      if (ws.userId && ws.userId !== id) users.delete(ws.userId);
      ws.userId = id;
      ws.displayName = shown;
      users.set(id, ws);
      ws.send(JSON.stringify({ type: "registered", userId: id, name: shown, iceServers: ICE_SERVERS }));
      broadcastPresence();
      return;
    }

    if (!ws.userId || !FORWARD.has(msg.type) || typeof msg.to !== "string") return;
    const target = users.get(msg.to);
    if (!target || target.readyState !== target.OPEN) {
      if (msg.type === "ring") ws.send(JSON.stringify({ type: "unavailable", callId: msg.callId, from: msg.to }));
      return;
    }
    target.send(JSON.stringify({ ...msg, from: ws.userId, fromName: ws.displayName }));
}

function dropClient(ws) {
  if (ws.userId) console.log(`[line] ${ws.userId.slice(0, 6)}… left (${ws.replaced ? "replaced" : "closed"}): ${ws.about}`);
  if (ws.userId && users.get(ws.userId) === ws) {
    users.delete(ws.userId);
    broadcastPresence();
  }
}

// ---- Relay mode -----------------------------------------------------------
// Some mobile networks (e.g. MTN data) block the always-open connection.
// Those phones talk to porchbook.vercel.app, which forwards here over plain
// HTTP: each phone gets a mailbox that it empties every second or two.
const relays = new Map(); // session -> relay client
const RELAY_IDLE_MS = 20000;

function makeRelayClient(about) {
  const session = require("crypto").randomBytes(18).toString("base64url");
  const client = {
    session,
    about: `${about} | relay`,
    queue: [],
    lastSeen: Date.now(),
    OPEN: 1,
    readyState: 1,
    send(text) {
      if (this.queue.length < 500) this.queue.push(text);
    },
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      // A replaced phone keeps its mailbox briefly so it can collect the
      // "replaced" note and step aside instead of fighting back.
      if (!this.replaced) relays.delete(this.session);
      dropClient(this);
    },
  };
  relays.set(session, client);
  return client;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 256 * 1024) req.destroy();
    });
    req.on("end", () => {
      try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

async function handleRelay(req, res) {
  const key = process.env.RELAY_KEY;
  if (key && req.headers["x-relay-key"] !== key) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "forbidden" }));
  }
  const body = await readBody(req);
  const reply = (obj) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  if (body.op === "register") {
    const client = makeRelayClient(String(body.about || "relay").slice(0, 160));
    await handleMessage(client, { type: "register", name: body.name, label: body.label, pass: body.pass });
    const messages = client.queue.splice(0);
    return reply({ session: client.session, messages });
  }
  const client = relays.get(String(body.session || ""));
  if (!client) return reply({ gone: true });
  if (client.readyState === 3) {
    relays.delete(client.session);
    return reply({ messages: client.queue.splice(0), gone: true });
  }
  client.lastSeen = Date.now();
  if (body.op === "send" && body.message && typeof body.message === "object") {
    const list = Array.isArray(body.message) ? body.message : [body.message];
    for (const m of list.slice(0, 50)) if (m && typeof m === "object") await handleMessage(client, m);
  }
  if (body.op === "leave") {
    client.close();
    return reply({ ok: true });
  }
  return reply({ messages: client.queue.splice(0) });
}

setInterval(() => {
  const now = Date.now();
  for (const client of relays.values()) {
    if (now - client.lastSeen <= RELAY_IDLE_MS) continue;
    client.close();
    relays.delete(client.session);
  }
}, 5000);

wss.on("connection", (ws, req) => {
  ws.isAlive = true;
  ws.about = describe(req);
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    handleMessage(ws, msg).catch((error) => console.error("[line] message failed:", error.message));
  });

  ws.on("close", () => dropClient(ws));
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log(`Porchbook call server on :${PORT}`));

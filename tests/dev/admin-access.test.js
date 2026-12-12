/**
 * Config.AdminAccess, against a real PocketBase running the resource's own
 * pb_hooks. Requests that carry tLib's X-Forwarded-For are what reach
 * PocketBase from outside; requests without it are tDB and local shells.
 *
 * Dev harness. Run from the resource root: node tests/dev/admin-access.test.js
 */
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawn, spawnSync } = require("child_process");
const access = require("../../pb_hooks/admin-access.js");

const ROOT = path.resolve(__dirname, "..", "..");
const PB_BIN = path.join(
  ROOT,
  process.platform === "win32" ? ".runtime/pocketbase-win.exe" : ".runtime/pocketbase-linux"
);
const PORT = 8241;
const URL = `http://127.0.0.1:${PORT}`;
const EMAIL = "access@example.com";
const PASSWORD = "access-password-123";
// PocketBase's fixed id for the system _superusers collection.
const SUPERUSERS_ID = "pbc_3142635823";

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, label, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  FAIL  ${label}`);
    if (detail !== undefined) console.log(`        ${detail}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\n=== isPrivateAddress");
for (const ip of [
  "127.0.0.1",
  "10.1.2.3",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.64.1",
  "::1",
  "::ffff:192.168.64.1",
  "fd12::1",
  "[::1]",
]) {
  ok(access.isPrivateAddress(ip), `${ip} is local`);
}
for (const ip of [
  "172.11.122.115",
  "172.32.0.1",
  "8.8.8.8",
  "2600:1702::1",
  "fe80::1",
  "",
  "not-an-ip",
]) {
  ok(!access.isPrivateAddress(ip), `${ip || "(empty)"} is not local`);
}

console.log("\n=== isAdminPath");
const id = () => SUPERUSERS_ID;
for (const p of [
  "/_",
  "/_/",
  "/_/#/login",
  "//_/",
  "/api/admins/auth-with-password",
  "/api/collections/_superusers/auth-with-password",
  "/API/Collections/_SUPERUSERS/request-otp",
  `/api/collections/${SUPERUSERS_ID}/auth-with-password`,
]) {
  ok(access.isAdminPath(p, id), `${p} is an admin path`);
}
for (const p of [
  "/api/health",
  "/api/realtime",
  "/api/collections/users/auth-with-password",
  "/api/tdb/query",
  "/_x",
]) {
  ok(!access.isAdminPath(p, id), `${p} is not an admin path`);
}
ok(
  access.isAdminPath("/api/collections/_superusers/x", () => {
    throw new Error("no app");
  }),
  "a failed id lookup still blocks the name"
);

async function waitForHealth(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${URL}/api/health`)).ok) return true;
    } catch (_) {}
    await sleep(200);
  }
  return false;
}

async function startServer(mode) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdb-access-"));
  const hooksDir = `${dataDir}-hooks`;
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const file of fs.readdirSync(path.join(ROOT, "pb_hooks"))) {
    fs.copyFileSync(path.join(ROOT, "pb_hooks", file), path.join(hooksDir, file));
  }
  spawnSync(PB_BIN, ["superuser", "upsert", EMAIL, PASSWORD, "--dir", dataDir], {
    encoding: "utf8",
  });
  if (mode !== null) fs.writeFileSync(path.join(dataDir, access.MODE_FILE), `${mode}\n`);

  const server = spawn(
    PB_BIN,
    [
      "serve",
      `--http=127.0.0.1:${PORT}`,
      "--dir",
      dataDir,
      "--hooksDir",
      hooksDir,
      "--migrationsDir",
      path.join(dataDir, "migrations"),
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let output = "";
  server.stdout.on("data", (d) => (output += d.toString()));
  server.stderr.on("data", (d) => (output += d.toString()));
  if (!(await waitForHealth())) {
    server.kill();
    throw new Error(`PocketBase never became healthy:\n${output}`);
  }
  return {
    output: () => output,
    async stop() {
      server.kill();
      await sleep(500);
      for (const dir of [dataDir, hooksDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (_) {}
      }
    },
  };
}

async function request(method, route, { headers = {}, body, token } = {}) {
  const res = await fetch(`${URL}${route}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: token } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_) {}
  return { status: res.status, json };
}

const login = (headers) =>
  request("POST", "/api/collections/_superusers/auth-with-password", {
    headers,
    body: { identity: EMAIL, password: PASSWORD },
  });

// What tLib's doors send.
const PUBLIC = { "X-Forwarded-For": "172.11.122.115", "X-Forwarded-Prefix": "/tDB" };
const TUNNEL = { "X-Forwarded-For": "192.168.64.1", "X-Forwarded-Prefix": "/tDB" };
const CLOUDFLARED = { ...TUNNEL, "Cf-Connecting-IP": "172.11.122.115", "Cf-Ray": "abc-IAD" };

async function main() {
  console.log("\n=== local mode");
  let pb = await startServer("local");
  try {
    const direct = await login({});
    const token = direct.json && direct.json.token;
    ok(direct.status === 200 && Boolean(token), `direct superuser login works (${direct.status})`);
    ok((await request("GET", "/_/")).status === 200, "direct /_/ is served");
    ok(
      (await request("POST", "/api/tdb/query", { token, body: { sql: "SELECT 1 AS a" } }))
        .status === 200,
      "direct superuser SQL works (tDB's own path)"
    );

    for (const [route, method] of [
      ["/_/", "GET"],
      ["/api/collections/_superusers/auth-with-password", "POST"],
      ["/api/collections/_SUPERUSERS/auth-with-password", "POST"],
      [`/api/collections/${SUPERUSERS_ID}/auth-with-password`, "POST"],
      ["/api/collections/_superusers/request-otp", "POST"],
      ["/api/admins/auth-with-password", "POST"],
    ]) {
      const r = await request(method, route, {
        headers: PUBLIC,
        body: method === "POST" ? { identity: EMAIL, password: PASSWORD } : undefined,
      });
      ok(r.status === 403, `public ${method} ${route} is refused (${r.status})`);
    }
    // The router's own redirect, before any middleware runs. It only leads to /_/.
    const bare = await fetch(`${URL}/_`, { redirect: "manual", headers: PUBLIC });
    ok(
      bare.status === 403 ||
        (bare.status >= 301 && bare.status <= 308 && bare.headers.get("location") === "/_/"),
      `public GET /_ is refused or sent to /_/ (${bare.status} ${bare.headers.get("location")})`
    );
    const tokenFromOutside = await request("GET", "/api/collections", { headers: PUBLIC, token });
    ok(
      tokenFromOutside.status === 403,
      `a superuser token from outside is refused (${tokenFromOutside.status})`
    );
    const sqlFromOutside = await request("POST", "/api/tdb/query", {
      headers: PUBLIC,
      token,
      body: { sql: "SELECT 1" },
    });
    ok(
      sqlFromOutside.status === 403,
      `superuser SQL from outside is refused (${sqlFromOutside.status})`
    );
    ok(
      (await request("GET", "/api/health", { headers: PUBLIC })).status === 200,
      "public /api/health still answers"
    );

    ok(
      (await request("GET", "/_/", { headers: CLOUDFLARED })).status === 403,
      "cloudflared from a private peer is refused"
    );
    ok((await login(CLOUDFLARED)).status === 403, "cloudflared superuser login is refused");
    ok(
      (await request("GET", "/_/", { headers: { ...TUNNEL, Via: "1.1 proxy" } })).status === 403,
      "a Via header is refused"
    );
    ok(
      (await request("GET", "/_/", { headers: { "X-Forwarded-Prefix": "/tDB" } })).status === 403,
      "relayed with no X-Forwarded-For is refused"
    );
    ok(
      (
        await request("GET", "/_/", {
          headers: { ...TUNNEL, "X-Forwarded-For": "8.8.8.8, 127.0.0.1" },
        })
      ).status === 403,
      "a forwarded list is refused"
    );

    ok(
      (await request("GET", "/_/", { headers: TUNNEL })).status === 200,
      "SSH tunnel (private peer, no proxy markers) gets /_/"
    );
    const tunnelLogin = await login(TUNNEL);
    ok(tunnelLogin.status === 200, `SSH tunnel superuser login works (${tunnelLogin.status})`);
    ok(
      (
        await request("GET", "/_/", {
          headers: { ...TUNNEL, "X-Forwarded-For": "::ffff:10.0.0.5" },
        })
      ).status === 200,
      "an IPv4-mapped private peer gets /_/"
    );
  } finally {
    await pb.stop();
  }

  console.log("\n=== no mode file");
  pb = await startServer(null);
  try {
    ok(
      (await request("GET", "/_/", { headers: PUBLIC })).status === 403,
      "a missing mode file reads as local"
    );
  } finally {
    await pb.stop();
  }

  console.log("\n=== public mode");
  pb = await startServer("public");
  try {
    ok((await request("GET", "/_/", { headers: PUBLIC })).status === 200, "public /_/ is served");
    ok((await login(PUBLIC)).status === 200, "public superuser login works");
    ok(!pb.output().includes("pbinstall"), "PocketBase never asked for web installation");
  } finally {
    await pb.stop();
  }

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  if (fail) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exitCode = 1;
});

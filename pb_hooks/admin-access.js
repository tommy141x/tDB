/// <reference path="../pb_data/types.d.ts" />

// Config.AdminAccess = "local": the admin UI and every superuser request answer
// only to this machine and its private network.
//
// Decided here rather than in tLib because only PocketBase knows a request is
// superuser-authenticated, and because tLib's two doors (its own listener and
// the FiveM server port) both reach PocketBase through this one place. Both
// doors OVERWRITE X-Forwarded-For with the peer they saw (lib/http/headers.ts,
// sv_http_ingress.lua), so a client cannot forge it; the real public IP arrives
// through the FiveM port, and a reverse proxy on the same machine (cloudflared,
// nginx) arrives as a private peer. cloudflared adds Cf-Connecting-IP, which a
// client cannot strip, so any proxy marker means "came from outside".
//
// The blind spot: a proxy on this machine that adds none of those markers
// (plain nginx, Caddy) looks local. The docs say so.
//
// Plain module, loaded with require() inside the handler: hook handlers run in
// a pooled runtime that cannot see a .pb.js file's scope.

const MODE_FILE = "tdb-admin-access";

// Headers only a proxy or CDN adds. A client adding one only locks itself out.
const PROXY_MARKERS = ["cf-connecting-ip", "cf-ray", "true-client-ip", "forwarded", "via"];

// Per pooled runtime. tDB writes the file before it starts PocketBase, so it
// cannot change under a running instance.
let cachedMode = null;

/**
 * "public" or "local". A missing or unreadable file reads as "local": tDB
 * writes it before every start, so its absence means something is wrong, and
 * the admin UI staying shut is the safe way to be wrong.
 */
function mode(readFile) {
  if (cachedMode !== null) return cachedMode;
  let value = "";
  try {
    value = String(readFile(MODE_FILE) || "").trim();
  } catch (_) {}
  cachedMode = value === "public" ? "public" : "local";
  return cachedMode;
}

function isPrivateAddress(raw) {
  let ip = String(raw || "")
    .trim()
    .toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  // A dual-stack listener reports IPv4 peers as ::ffff:a.b.c.d.
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);

  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (ip === "::1") return true;
  // fc00::/7, unique local.
  return /^f[cd][0-9a-f]{0,2}:/.test(ip);
}

/**
 * Lowercased because PocketBase matches a collection name case-insensitively,
 * and slashes collapsed so `//_/` is not a way around `/_/`.
 */
function isAdminPath(rawPath, superusersId) {
  const p = String(rawPath || "/")
    .toLowerCase()
    .replace(/\/{2,}/g, "/");
  if (p === "/_" || p.startsWith("/_/")) return true;
  if (p === "/api/admins" || p.startsWith("/api/admins/")) return true;
  // By name or by id: /api/collections/{collectionIdOrName}/... takes either.
  const m = p.match(/^\/api\/collections\/([^/]+)(\/|$)/);
  if (!m) return false;
  if (m[1] === "_superusers") return true;
  // A lookup that fails leaves the name check, which still holds.
  let id = "";
  try {
    id = String(superusersId() || "").toLowerCase();
  } catch (_) {}
  return id !== "" && m[1] === id;
}

/**
 * Whether a request may proceed. `header(name)` returns "" when absent.
 *
 * `superuser` is whether the request carries a valid superuser token, which
 * covers every admin API the paths above do not: collections, settings, logs,
 * backups, tDB's own /api/tdb/* SQL routes.
 */
function allowed({ path, header, superuser, superusersId, readFile }) {
  // tLib always sets these on what it relays. Without any of them the request
  // came straight to PocketBase's loopback port: tDB itself, or a shell on this
  // machine.
  const forwardedFor = header("x-forwarded-for");
  const viaRouter =
    forwardedFor !== "" || header("x-forwarded-prefix") !== "" || header("x-forwarded-host") !== "";
  if (!viaRouter) return true;

  if (!superuser && !isAdminPath(path, superusersId)) return true;
  if (mode(readFile) === "public") return true;

  for (const name of PROXY_MARKERS) {
    if (header(name) !== "") return false;
  }
  // tLib writes exactly one address. A list, or none, did not come from tLib.
  if (forwardedFor === "" || forwardedFor.indexOf(",") !== -1) return false;
  return isPrivateAddress(forwardedFor);
}

module.exports = { MODE_FILE, allowed, isAdminPath, isPrivateAddress };

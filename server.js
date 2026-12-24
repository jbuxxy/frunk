// Frunk — tiny zero-dependency server: static files + a JSON site list.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");

const { createAccounts, SESSION_DAYS } = require("./accounts");
const { createAccess } = require("./access");
const { createDb } = require("./db");
const { createMailer } = require("./mailer");
const fetcher = require("./fetcher");
const { createParties } = require("./party");
const { createApps } = require("./apps");
const { Readable } = require("node:stream");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
// The public default page (what signed-out visitors see; new accounts start from a copy).
const SITES_FILE = path.join(DATA_DIR, "default.json");
const PUBLIC_URL = (process.env.FRUNK_PUBLIC_URL || "").replace(/\/$/, "");
// FSP's public address: a party car streams straight from there (with a ticket).
const FSP_PUBLIC = (process.env.FSP_PUBLIC_URL || "").replace(/\/$/, "");
const FSP_ORIGIN = (() => { try { return FSP_PUBLIC && new URL(FSP_PUBLIC).origin; } catch { return ""; } })();
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
// Sign in with Plex: anyone the Plex server (PLEX_URL) is shared with, no invite needed.
const PLEX_SIGN_IN = /^(1|true|yes|on)$/i.test((process.env.PLEX_SIGN_IN || "").trim()) && !!process.env.PLEX_URL;
const PUBLIC_DIR = path.join(__dirname, "public");
// Reverse proxies (IPs or CIDRs, comma-separated) whose X-Forwarded-*/X-Real-IP
// headers are believed. Anyone else could fake those headers.
const TRUSTED_PROXIES = new net.BlockList();
for (const entry of (process.env.TRUSTED_PROXIES || "127.0.0.1,::1").split(",").map((x) => x.trim()).filter(Boolean)) {
  const [addr, bits] = entry.split("/");
  const type = net.isIP(addr) === 6 ? "ipv6" : "ipv4";
  if (bits) TRUSTED_PROXIES.addSubnet(addr, Number(bits), type);
  else TRUSTED_PROXIES.addAddress(addr, type);
}
// The release (FRUNK_VERSION from CI — the vYYYY.M.N tag, or the latest one for
// a main build — else package.json's) and the commit this image was built
// from — main ships between releases, so both are shown.
const APP_VERSION = (process.env.FRUNK_VERSION || "").trim() || require("./package.json").version;
const BUILD = (process.env.FRUNK_BUILD_SHA || "").trim().slice(0, 7) || undefined;
// Changes every server start (i.e. every deploy), so browsers never keep stale CSS/JS.
const ASSET_VERSION = Date.now().toString(36);

// Generic starter page: what signed-out visitors see and what new accounts start with.
const SEED = [
  { name: "YouTube", url: "https://www.youtube.com" },
  { name: "Netflix", url: "https://www.netflix.com" },
  { name: "Disney+", url: "https://www.disneyplus.com" },
  { name: "Prime Video", url: "https://www.primevideo.com" },
  { name: "HBO Max", url: "https://play.hbomax.com" },
  { name: "Hulu", url: "https://www.hulu.com" },
  { name: "Spotify", url: "https://open.spotify.com" },
  { name: "YouTube Music", url: "https://music.youtube.com" },
  { name: "Twitch", url: "https://www.twitch.tv" },
].map((s) => ({ id: crypto.randomUUID(), ...s }));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

// The settings row "default", loaded at start (loadSites()) and kept in memory as text.
// Parsed on each read so callers always get their own copy.
let sitesText = null;
async function loadSites() {
  const { rows } = await store.query("SELECT value FROM settings WHERE key = 'default'");
  if (rows.length) { sitesText = JSON.stringify(rows[0].value, null, 2); return; }
  // First start: an older version's sites.json (or the seed) goes in.
  let text = null;
  try { text = fs.readFileSync(SITES_FILE, "utf8"); } catch (err) { if (err.code !== "ENOENT") throw err; }
  writeSites(text ? JSON.parse(text) : SEED);
  if (text) { await sitesWrite; fs.renameSync(SITES_FILE, `${SITES_FILE}.imported`); }
}
let sitesWrite = Promise.resolve();
function readSites() {
  return JSON.parse(sitesText);
}

function writeSites(sites) {
  sitesText = JSON.stringify(sites, null, 2);
  const value = sitesText;
  sitesWrite = sitesWrite.then(() => store.query(
    "INSERT INTO settings (key, value) VALUES ('default', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [value],
  )).catch((err) => console.error(`[db] couldn't save the default page: ${err.message}`));
}

function validSites(body) {
  if (!Array.isArray(body) || body.length > 200) return null;
  const out = [];
  for (const s of body) {
    if (!s || typeof s.name !== "string" || typeof s.url !== "string") return null;
    let url;
    try {
      url = new URL(s.url);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    out.push({
      id: typeof s.id === "string" && s.id ? s.id : crypto.randomUUID(),
      name: s.name.trim().slice(0, 40) || url.hostname,
      url: url.href,
      color: /^#[0-9a-f]{6}$/i.test(s.color || "") ? s.color : undefined,
      icon: typeof s.icon === "string" && /^https?:\/\//i.test(s.icon.trim()) ? s.icon.trim() : undefined,
      logo: typeof s.logo === "string" && /^(di:[a-z0-9-]{1,80}|[a-z0-9]{1,60}|none)$/.test(s.logo) ? s.logo : undefined,
      // Ask to go fullscreen before opening it in the car; unset = the default (app.js).
      fullscreen: typeof s.fullscreen === "boolean" ? s.fullscreen : undefined,
    });
  }
  return out;
}

// ---------- Icons ----------
// Fetched by the server (on the LAN, so it can see private services that
// Google's favicon service can't), then cached in memory + on disk.
const ICON_DIR = path.join(DATA_DIR, "icons");
// Found icons live only on disk; memory holds just recent misses and lookups
// in progress, so it stays small however many tiles there are.
const iconMisses = new Map(); // key -> when the lookup found nothing (retried after 10 min)
const iconLookups = new Map(); // key -> in-flight lookup, shared by concurrent requests

// Recently fetched preview images, capped by total bytes (oldest dropped first).
// A miss is kept as null so a bad address isn't refetched on every redraw.
class ImageCache {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.map = new Map();
  }
  get(key) {
    return this.map.get(key);
  }
  set(key, img) {
    const size = img ? img.buf.length : 0;
    if (size > this.maxBytes / 4) return; // one huge image shouldn't flush the rest
    this.delete(key);
    this.map.set(key, img);
    this.bytes += size;
    for (const oldest of this.map.keys()) {
      if (this.bytes <= this.maxBytes && this.map.size <= 500) break;
      this.delete(oldest);
    }
  }
  delete(key) {
    const old = this.map.get(key);
    if (old) this.bytes -= old.buf.length;
    this.map.delete(key);
  }
}
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36";

// allowPrivate: may reach addresses on the server's own network (admins only).
async function fetchImage(url, allowPrivate) {
  const res = await fetcher.get(url, { allowPrivate, headers: { "user-agent": UA } });
  if (!res.ok || !(res.type.startsWith("image/") || res.type === "application/octet-stream")) return null;
  if (res.buf.length < 100) return null;
  return { type: res.type.startsWith("image/") ? res.type : "image/x-icon", buf: res.buf };
}

// Icons a page advertises (best first) plus <img> tags that look like logos.
async function scanPage(siteUrl, allowPrivate) {
  const res = await fetcher.get(siteUrl, { allowPrivate, headers: { "user-agent": UA }, maxBytes: 1024 * 1024 }).catch((err) => {
    if (err.code === "EPRIVATE") throw err;
    return { url: siteUrl, buf: Buffer.alloc(0) }; // too big or unreachable: still try the usual icon paths
  });
  const html = res.buf.toString("utf8").slice(0, 300_000);
  const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i")) || [])[1];
  const links = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = attr(tag, "rel")?.toLowerCase() || "";
    const href = attr(tag, "href");
    if (!href || !/(^|\s)(icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon)(\s|$)/.test(rel)) continue;
    const size = Number((attr(tag, "sizes") || "").split("x")[0]) || 0;
    // An SVG icon first: it's usually just the mark, where an apple-touch icon is
    // an opaque square (its own background) that looks boxed-in on a tile.
    const svg = /\.svg([?#]|$)/i.test(href) || /svg/i.test(attr(tag, "type") || "");
    const score = (svg ? 2000 : 0) + (rel.includes("apple-touch") ? 1000 : 0) + size - (rel === "mask-icon" ? 3000 : 0);
    links.push({ url: new URL(href, res.url).href, score });
  }
  links.sort((a, b) => b.score - a.score);
  const logos = [];
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    const src = attr(tag, "src");
    if (!src || src.startsWith("data:")) continue;
    if (/logo|brand|wordmark/i.test(`${src} ${attr(tag, "alt") || ""} ${attr(tag, "class") || ""} ${attr(tag, "id") || ""}`)) {
      logos.push(new URL(src, res.url).href);
    }
  }
  return { finalUrl: res.url, icons: links.map((l) => l.url), logos };
}

async function iconCandidates(siteUrl, allowPrivate) {
  const out = [];
  try {
    const { finalUrl, icons } = await scanPage(siteUrl, allowPrivate);
    out.push(...icons, new URL("/apple-touch-icon.png", finalUrl).href, new URL("/favicon.ico", finalUrl).href);
  } catch {}
  // Google's service only works for public sites, but it's a decent last resort.
  out.push(`https://www.google.com/s2/favicons?domain=${new URL(siteUrl).hostname}&sz=128`);
  return out;
}

// Choices for the Logo picker, in order: Dashboard Icons variants (plex ->
// plex, plex-alt, plex-light...), Simple Icons marks (youtubemusic -> youtube,
// youtubetv...), then images from the site itself.
const previewable = new Map(); // remote image URL the preview proxy may fetch -> allowPrivate
const previewCache = new ImageCache(8 * 1024 * 1024); // "<who> <image URL>" -> image | null
async function logoOptions(name, url, allowPrivate) {
  await Promise.all([loadBrands(), loadDashIcons()]);
  const options = [];
  const dash = dashFor({ name, url });
  if (dash) {
    // Family root: "youtube-music" -> also offer "youtube", "youtube-tv"...
    const parts = dash.split("-");
    let rootName = dash;
    for (let i = 1; i <= parts.length; i++) {
      if (dashNames.has(parts.slice(0, i).join("-"))) { rootName = parts.slice(0, i).join("-"); break; }
    }
    const family = [dash, ...dashFamily(rootName).filter((n) => n !== dash)].slice(0, 8);
    for (const n of family) options.push({ kind: "dash", name: n, preview: `/api/dash/${n}` });
  }
  const match = brandFor({ name, url });
  if (match && brands) {
    // Family root = shortest known slug that prefixes the match ("youtube" for "youtubemusic").
    let root = match.slug;
    for (let i = 3; i < match.slug.length; i++) {
      if (brands.has(match.slug.slice(0, i))) { root = match.slug.slice(0, i); break; }
    }
    const family = [...brands.keys()].filter((k) => k.startsWith(root)).sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const slug of [match.slug, ...family.filter((k) => k !== match.slug)].slice(0, 8)) {
      options.push({ kind: "brand", slug, hex: `#${brands.get(slug)}` });
    }
  }
  try {
    const { icons, logos } = await scanPage(url, allowPrivate);
    const seen = new Set();
    // Only logos hosted on the site's own domain (a dashboard page links plenty of
    // other apps' logos), and the two best icons (sites list one icon at many sizes).
    const domain = (h) => h.split(".").slice(-2).join(".");
    const own = logos.filter((l) => domain(new URL(l).hostname) === domain(new URL(url).hostname));
    for (const src of [...own.slice(0, 3), ...icons.slice(0, 2)]) {
      if (seen.has(src)) continue;
      seen.add(src);
      if (previewable.size > 500) previewable.clear();
      previewable.set(src, allowPrivate);
      previewCache.delete(`offered ${allowPrivate ? "private" : "public"} ${src}`); // the picture as it is now
      options.push({ kind: "image", src, preview: `/api/preview?u=${encodeURIComponent(src)}` });
    }
  } catch {}
  // What "Auto" would pick for this name + address, so the edit box can preview it.
  return { options, auto: artFor({ name, url }) || null };
}

// Separate cache entries, so a private-network icon never reaches an untrusted tile.
const iconKey = (site, allowPrivate) => crypto.createHash("sha1").update(`${allowPrivate ? "" : "public:"}${site.icon || site.url}`).digest("hex");
const ICON_FRESH_MS = 24 * 3600_000; // a site that changes its icon shows the new one within a day

async function getIcon(site, allowPrivate) {
  const key = iconKey(site, allowPrivate);
  const file = path.join(ICON_DIR, key);
  try {
    const meta = JSON.parse(fs.readFileSync(`${file}.json`, "utf8"));
    const buf = fs.readFileSync(file);
    // Old: fetch it again in the background (this answer stays the cached one; the new
    // file's stamp makes pages ask again).
    if (Date.now() - fs.statSync(file).mtimeMs > ICON_FRESH_MS && !iconLookups.has(key)) {
      iconLookups.set(key, findIcon(site, allowPrivate, key, file, true).catch(() => null).finally(() => iconLookups.delete(key)));
    }
    return { type: meta.type, buf };
  } catch {}
  if (Date.now() - (iconMisses.get(key) || 0) < 10 * 60_000) return null;
  if (!iconLookups.has(key)) {
    iconLookups.set(key, findIcon(site, allowPrivate, key, file).finally(() => iconLookups.delete(key)));
  }
  return iconLookups.get(key);
}

// A tile just saved from its edit box: its icon is fetched again now, so a changed
// icon shows at once (same address, new picture).
async function refreshIcon(site, allowPrivate) {
  const key = iconKey(site, allowPrivate);
  iconMisses.delete(key);
  await (iconLookups.get(key) || Promise.resolve()).catch(() => {});
  return findIcon(site, allowPrivate, key, path.join(ICON_DIR, key), true).catch(() => null);
}

async function findIcon(site, allowPrivate, key, file, keepOnMiss = false) {
  let hit = null;
  for (const url of site.icon ? [site.icon] : await iconCandidates(site.url, allowPrivate)) {
    hit = await fetchImage(url, allowPrivate).catch(() => null);
    if (hit) break;
  }
  if (hit) {
    fs.mkdirSync(ICON_DIR, { recursive: true });
    fs.writeFileSync(file, hit.buf);
    fs.writeFileSync(`${file}.json`, JSON.stringify({ type: hit.type }));
    iconMisses.delete(key);
  } else if (!keepOnMiss) {
    if (iconMisses.size > 1000) iconMisses.clear();
    iconMisses.set(key, Date.now());
  }
  return hit;
}

// ---------- Brand logos (Simple Icons) ----------
// Official single-color logos + brand colors for well-known services, used for
// the big Theater-style cards. Data is fetched once and cached under /data.
// Both logo sources can be pointed elsewhere (a mirror, or a local fake in tests).
const SI_BASE = process.env.SIMPLE_ICONS_URL || "https://cdn.jsdelivr.net/npm/simple-icons@latest";
const LOGO_DIR = path.join(DATA_DIR, "logos");
const BRANDS_FILE = path.join(DATA_DIR, "simple-icons.json");
let brands = null; // slug -> hex

function slugify(s) {
  return s.toLowerCase().replace(/\+/g, "plus").replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

// A remote JSON index kept on disk under /data and refreshed after 30 days.
// The returned loader resolves at once when loaded() is already true, and
// otherwise returns the in-flight download so callers can await it. After a
// failed download it waits 10 minutes before trying again, so requests don't
// each stall on the timeout while the CDN is unreachable.
function cachedIndex({ file, url, what, loaded, index }) {
  let loading = null;
  let failedAt = 0;
  return () => {
    if (loaded() || loading) return loading;
    if (Date.now() - failedAt < 10 * 60_000) return null;
    try {
      const stat = fs.statSync(file);
      index(JSON.parse(fs.readFileSync(file, "utf8")));
      if (Date.now() - stat.mtimeMs < 30 * 86_400_000) return null;
    } catch {}
    loading = fetch(url, { signal: AbortSignal.timeout(20_000) })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => {
        index(JSON.parse(text));
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(file, text);
      })
      .catch((err) => {
        failedAt = Date.now();
        console.warn(`Couldn't load ${what}: ${err.message}`);
      })
      .finally(() => (loading = null));
    return loading;
  };
}

// An SVG kept on disk under dir, fetched from remoteUrl the first time.
async function cachedSvg(dir, name, remoteUrl) {
  const file = path.join(dir, `${name}.svg`);
  try {
    return fs.readFileSync(file);
  } catch {}
  const res = await fetch(remoteUrl, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, buf);
  return buf;
}

const loadBrands = cachedIndex({
  file: BRANDS_FILE,
  url: `${SI_BASE}/data/simple-icons.json`,
  what: "brand list",
  loaded: () => brands,
  index: (list) => {
    brands = new Map();
    for (const i of Array.isArray(list) ? list : list.icons || []) brands.set(i.slug || slugify(i.title), i.hex);
  },
});

// Match by tile name first ("YouTube Music" -> youtubemusic), then hostname parts.
function brandFor(site) {
  if (!brands || site.logo === "none" || site.logo?.startsWith("di:")) return null;
  if (site.logo && brands.has(site.logo)) return { slug: site.logo, hex: `#${brands.get(site.logo)}` };
  for (const slug of siteKeys(site)) if (brands.has(slug)) return { slug, hex: `#${brands.get(slug)}` };
  return null;
}

// ---------- Full-color logos (Dashboard Icons) ----------
// homarr-labs/dashboard-icons: full-color SVG logos for self-hosted + streaming
// apps (the orange Plex chevron, Immich's pinwheel, Disney+, Hulu...). Primary
// logo source; Simple Icons is the fallback.
const DI_BASE = process.env.DASHBOARD_ICONS_URL || "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons";
const DI_FILE = path.join(DATA_DIR, "dashboard-icons.json");
const DI_DIR = path.join(DATA_DIR, "dashboard-icons");
let dashIcons = null; // dashless key -> first name, e.g. "plex" -> "plex"
let dashNames = null; // Set of names

const loadDashIcons = cachedIndex({
  file: DI_FILE,
  url: `${DI_BASE}/tree.json`,
  what: "dashboard icons",
  loaded: () => dashIcons,
  index: (tree) => {
    dashNames = new Set((tree.svg || []).map((f) => f.replace(/\.svg$/, "")));
    dashIcons = new Map();
    for (const n of dashNames) {
      const key = n.replace(/-/g, "");
      if (!dashIcons.has(key)) dashIcons.set(key, n);
    }
  },
});

function siteKeys(site) {
  const host = new URL(site.url).hostname.split(".").slice(0, -1).filter((p) => !["www", "app", "open", "web"].includes(p));
  return [slugify(site.name), slugify([...host].reverse().join("")), ...host.map(slugify)].filter(Boolean);
}

function dashFor(site) {
  if (!dashIcons) return null;
  for (const key of siteKeys(site)) if (dashIcons.has(key)) return dashIcons.get(key);
  return null;
}

// Every variant of an icon: plex -> plex, plex-alt, plex-light, plex-alt-light...
function dashFamily(name) {
  return [...dashNames].filter((n) => n === name || n.startsWith(`${name}-`))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function iconVersion(str) {
  let v = 0;
  for (const c of str) v = (v * 31 + c.charCodeAt(0)) >>> 0;
  return v.toString(36);
}

// What a card shows, computed on the fly (never stored; validSites drops it):
//   { type: "image", src }       Dashboard Icons logo (primary) or custom image
//   { type: "mark", slug, hex }  single-color Simple Icons logo (fallback), tinted by the client
function artFor(site) {
  if (site.icon) return { type: "image", src: `/api/icon/${site.id}?v=${iconVersion(site.icon)}${iconStamp(site)}` };
  if (site.logo === "none") return null;
  if (site.logo?.startsWith("di:")) {
    const name = site.logo.slice(3);
    return dashNames?.has(name) ? { type: "image", src: `/api/dash/${name}` } : null;
  }
  if (!site.logo) {
    const dash = dashFor(site);
    if (dash) return { type: "image", src: `/api/dash/${dash}` };
  }
  const brand = brandFor(site);
  return brand ? { type: "mark", ...brand } : null;
}

async function withBrands(sites) {
  await Promise.all([loadBrands(), loadDashIcons()]);
  return sites.map((s) => {
    const art = artFor(s);
    // A site's own icon (the fallback): its version, so the browser asks again once
    // Frunk has fetched a new one (icons are cached for a day).
    return { ...s, art: art || undefined, iconV: art ? undefined : iconStamp(s) || undefined };
  });
}

// When Frunk last fetched this site's icon (either cache entry), as a short stamp; ""
// if it hasn't yet.
function iconStamp(site) {
  for (const prefix of ["", "public:"]) {
    const key = crypto.createHash("sha1").update(`${prefix}${site.icon || site.url}`).digest("hex");
    try {
      return fs.statSync(path.join(ICON_DIR, key)).mtimeMs.toString(36).replace(".", "");
    } catch {}
  }
  return "";
}

function isTrustedProxy(addr) {
  const ip = String(addr || "").trim().replace(/^::ffff:/, "");
  return !!net.isIP(ip) && TRUSTED_PROXIES.check(ip, net.isIP(ip) === 6 ? "ipv6" : "ipv4");
}
const fromTrustedProxy = (req) => isTrustedProxy(req.socket.remoteAddress);

// Only a fallback: set FRUNK_PUBLIC_URL so links never depend on request headers.
function requestOrigin(req) {
  const trusted = fromTrustedProxy(req);
  const proto = (trusted && req.headers["x-forwarded-proto"]) || "http";
  return `${proto}://${(trusted && req.headers["x-forwarded-host"]) || req.headers.host}`;
}

// Applied to every response.
const { describe: describeDevice, ACCEPT_CH } = require("./device-info");
const SECURITY_HEADERS = {
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client", // WebAssembly: the car player's decoder
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style", // Google's button injects inline styles
    "font-src 'self'",
    "img-src 'self' data: https://lh3.googleusercontent.com", // Google profile photos
    `connect-src 'self' https://accounts.google.com/gsi/ https://test-streams.mux.dev${FSP_ORIGIN ? ` ${FSP_ORIGIN}` : ""}`, // Watch Party test stream; FSP: car streams (tickets)
    "media-src 'self' blob: https://test-streams.mux.dev", // blob: for hls.js (MediaSource)
    "frame-src https://accounts.google.com/gsi/",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "accept-ch": ACCEPT_CH, // the phone's model and system version, for Signed-in devices
};
// For images served from our origin (some fetched from other sites): an SVG
// opened directly must not be able to run scripts here.
function sendImage(res, type, buf, cacheControl) {
  res.writeHead(200, {
    "content-type": type,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  res.end(buf);
}

function json(res, status, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Bytes are joined before decoding: a character split across two chunks
    // would otherwise turn into "\uFFFD".
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 256 * 1024) req.destroy(new Error("body too large"));
    });
    req.on("end", () => {
      const data = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(data ? JSON.parse(data) : null);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

// ---------- Email (invites) ----------
const mailer = createMailer({
  host: process.env.SMTP_HOST,
  port: process.env.SMTP_PORT,
  user: process.env.SMTP_USER,
  pass: process.env.SMTP_PASSWORD,
  from: process.env.SMTP_FROM || `Frunk <${process.env.SMTP_USER}>`,
});

// Kept in /data so it survives restarts (container logs don't).
function mailLog(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  console.log(entry);
  try {
    fs.appendFileSync(path.join(DATA_DIR, "mail.log"), `${entry}\n`);
  } catch {}
}

const escapeHtml = (str) => String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Invite (or password reset) email. Returns null on success, or the error text.
// inviter: who sent it (null: they asked for it themselves, from Forgot password).
async function emailInvite(invite, link, inviter) {
  if (!mailer) return "Email isn't set up";
  const isReset = !!accounts.byEmail(invite.email);
  const kind = isReset ? "password reset" : "invite";
  const who = inviter ? (inviter.name || inviter.email.split("@")[0]).trim() : "Frunk";
  const tiles = (invite.tiles || []).map((t) => t.name);
  const subject = isReset ? "Reset your Frunk password" : `${who} invited you to Frunk`;
  const lead = isReset
    ? "Use the button below to choose a new password for Frunk."
    : `${who} invited you to Frunk, a fullscreen launcher for your car's browser with big touch-friendly tiles.`;
  const extra = tiles.length ? `Your page will start with: ${tiles.join(", ")}.` : "";
  const google = isReset ? "" : `You can also just tap “Continue with Google” on Frunk using ${invite.email}.`;
  const text = [lead, "", `${isReset ? "Reset password" : "Join Frunk"}: ${link}`, "", extra, google,
    "", "This link works once and expires in 14 days."].join("\n");
  const button = isReset ? "Choose a new password" : "Join Frunk";
  const html = `<!doctype html><html><body style="margin:0;background:#0f1114;font-family:Inter,Arial,sans-serif;color:#e8eaed">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f1114;padding:32px 16px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#181b20;border-radius:20px;padding:32px">
<tr><td style="font-size:28px;font-weight:700;letter-spacing:.12em;color:#fff">FRUNK</td></tr>
<tr><td style="padding-top:20px;font-size:17px;line-height:1.5;color:#e8eaed">${escapeHtml(lead)}</td></tr>
${extra ? `<tr><td style="padding-top:12px;font-size:15px;line-height:1.5;color:#8e939b">${escapeHtml(extra)}</td></tr>` : ""}
<tr><td style="padding:28px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#3e6ae1;color:#fff;text-decoration:none;font-weight:700;letter-spacing:.06em;padding:16px 28px;border-radius:999px">${button}</a></td></tr>
${google ? `<tr><td style="font-size:14px;line-height:1.5;color:#8e939b">${escapeHtml(google)}</td></tr>` : ""}
<tr><td style="padding-top:16px;font-size:13px;color:#5d626a">This link works once and expires in 14 days. If you weren't expecting this, you can ignore it.</td></tr>
</table></td></tr></table></body></html>`;
  try {
    // Sent as "<inviter> via Frunk". No Reply-To: a free-mail reply address on a
    // custom sending domain scores as forged with spam filters.
    await mailer.send({ to: invite.email, subject, text, html, fromName: inviter ? `${who} via Frunk` : "Frunk" });
    mailLog(`sent ${kind} to ${invite.email}`);
    return null;
  } catch (err) {
    mailLog(`FAILED ${kind} to ${invite.email}: ${err.message}`);
    return err.message;
  }
}

// ---------- Accounts + sessions ----------
// The database (db.js): SQLite in DATA_DIR, or Postgres with DATABASE_URL or
// DATABASE_URL_FILE. Opened at start (see the bottom), before anything is read.
let storeReal = null;
const storeReady = createDb({ dataDir: DATA_DIR }).then((db) => (storeReal = db));
const store = {
  query: async (...a) => (await storeReady).query(...a),
  sync: async (t) => (await storeReady).sync(t),
  remember: (...a) => storeReal.remember(...a),
};
const accounts = createAccounts({ dataDir: DATA_DIR, ownerEmail: process.env.FRUNK_OWNER_EMAIL, store });
const access = createAccess({ dataDir: DATA_DIR, store });
const COOKIE = "frunk_session";

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    // Other apps on the same domain can share this cookie header; their values
    // aren't always valid URI encoding, so never let one break the request.
    const raw = part.slice(i + 1).trim();
    let value = raw;
    try { value = decodeURIComponent(raw); } catch {}
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}

function publicOrigin(req) {
  return PUBLIC_URL || requestOrigin(req);
}

function setCookie(res, req, name, value, maxAgeSec) {
  const secure = publicOrigin(req).startsWith("https:") ? "; Secure" : "";
  const prev = res.getHeader("set-cookie") || [];
  res.setHeader("set-cookie", [...[].concat(prev),
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`]);
}

// The address as people know it ("::ffff:1.2.3.4" -> "1.2.3.4").
const plainIp = (req) => String(clientIp(req) || "").replace(/^::ffff:/, "");
// how: "google", "plex", "password", "invite" or "phone" (shown under Signed-in devices).
function startSession(res, req, user, how) {
  setCookie(res, req, COOKIE, accounts.createSession(user.id, { device: describeDevice(req), ip: plainIp(req), how }), SESSION_DAYS * 86400);
}

function currentUser(req) {
  return accounts.userForSession(cookies(req)[COOKIE], plainIp(req), () => describeDevice(req));
}

// Per-IP attempt counts over a 15-minute window: password failures (max 10)
// and pairing starts (max 20).
const RATE_WINDOW = 15 * 60_000;
const failures = new Map(); // ip -> { count, since }
const forgotten = new Map(); // ip -> Forgot password requests
const forgotSent = new Map(); // email -> when its last reset link went out
// The visitor's address. A trusted proxy's X-Real-IP is set, not appended, so
// it's used as is. X-Forwarded-For is appended to by each hop and its left end
// is whatever the client sent, so it's read from the right, skipping our own
// proxies, and the first address they didn't vouch for is the client.
function clientIp(req) {
  if (!fromTrustedProxy(req)) return req.socket.remoteAddress;
  if (req.headers["x-real-ip"]) return String(req.headers["x-real-ip"]).trim();
  const hops = String(req.headers["x-forwarded-for"] || "").split(",").map((h) => h.trim()).filter(Boolean);
  while (hops.length > 1 && isTrustedProxy(hops.at(-1))) hops.pop();
  return hops.at(-1) || req.socket.remoteAddress;
}
setInterval(() => {
  for (const [e, at] of forgotSent) if (Date.now() - at >= RATE_WINDOW) forgotSent.delete(e);
  for (const [id, p] of plexPins) if (Date.now() - p.created >= PLEX_PIN_MS) plexPins.delete(id);
  for (const map of [failures, pairStarts, forgotten, plexStarts]) {
    for (const [ip, f] of map) if (Date.now() - f.since >= RATE_WINDOW) map.delete(ip);
  }
}, RATE_WINDOW).unref();
function overLimit(map, ip, max) {
  const f = map.get(ip);
  return !!f && Date.now() - f.since < RATE_WINDOW && f.count >= max;
}
function noteAttempt(map, ip) {
  const f = map.get(ip);
  if (!f || Date.now() - f.since >= RATE_WINDOW) map.set(ip, { count: 1, since: Date.now() });
  else f.count++;
}

// ---------- Sign in with your phone (QR pairing) ----------
// The car shows a QR code + short code; a signed-in phone approves it; the car's
// next poll gets a session. Pairings live in memory for 10 minutes.
const PAIR_MS = 10 * 60_000;
const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const pairs = new Map(); // id -> { code, created, status: "pending"|"approved"|"denied", userId }
const pairStarts = new Map(); // ip -> { count, since }

function newPairCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join("");
  } while ([...pairs.values()].some((p) => p.code === code));
  return code;
}

function findPair(code) {
  code = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const [id, p] of pairs) {
    if (Date.now() - p.created > PAIR_MS) pairs.delete(id);
    else if (p.code === code) return p;
  }
  return null;
}

// ---------- Sign in with Plex (PLEX_SIGN_IN) ----------
// Either on Plex's own page, which comes back here, or with a 4-character code entered at
// plex.tv/link while the sign-in box polls. Plex numbers its codes in order, so a browser
// only ever holds a random id for one, in a cookie: it can't ask about someone else's.
const PLEX_PIN_MS = 15 * 60_000; // Plex's own limit
const PLEX_COOKIE = { web: "frunk_plex", code: "frunk_plexcode" };
const plexPins = new Map(); // random id -> { pinId, kind, created }
const plexStarts = new Map(); // ip -> { count, since }
function keepPlexPin(req, res, kind, id, pinId) {
  plexPins.set(id, { pinId, kind, created: Date.now() });
  setCookie(res, req, PLEX_COOKIE[kind], id, PLEX_PIN_MS / 1000);
}
function plexPin(req, kind) {
  const id = cookies(req)[PLEX_COOKIE[kind]];
  const pin = id && plexPins.get(id);
  return pin && pin.kind === kind && Date.now() - pin.created < PLEX_PIN_MS ? { id, ...pin } : null;
}
// Signs this browser in once Plex says who they are: null while waiting, { ok }, or { code }.
async function finishPlex(req, res, kind, pin) {
  let found;
  try {
    found = await apps.byId("plex").link.check(pin.pinId);
  } catch (err) {
    plexPins.delete(pin.id);
    console.warn(`Plex sign-in failed (${clientIp(req)}): ${err.message}`);
    return { code: /^That /.test(err.message) ? "plex_no_access" : "plex_failed" };
  }
  if (!found) return null;
  if (!plexPins.delete(pin.id)) return { code: "expired" }; // another request just used it
  setCookie(res, req, PLEX_COOKIE[kind], "", 0);
  const result = accounts.signInWithPlex(found.who, readSites());
  if (result.error) {
    console.warn(`Plex sign-in refused (${found.account}): ${result.error}`);
    return { code: result.code };
  }
  console.log(`Plex sign-in: ${result.user.email}`);
  startSession(res, req, result.user, "plex");
  return { ok: true };
}

// ---------- Google sign-in (OpenID Connect, authorization code flow) ----------
function googleRedirectUri(req) {
  return `${publicOrigin(req)}/auth/google/callback`;
}

function redirect(res, location) {
  res.writeHead(302, { location, "cache-control": "no-store" });
  res.end();
}

async function googleCallback(req, res, params) {
  // Only a short code goes in the address; the page has the wording, so a
  // crafted link can't put arbitrary text in the sign-in box.
  const fail = (code, why = code) => {
    console.warn(`Google sign-in failed (${clientIp(req)}): ${why}`);
    return redirect(res, `/?signin_error=${code}`);
  };
  if (params.get("error")) return fail("cancelled", `google returned ${params.get("error")}`);
  // Several attempts can be in flight (tapped twice, page reloaded while
  // approving on the phone), so the cookie keeps the last few states.
  const states = String(cookies(req).frunk_oauth || "").split(".").filter(Boolean);
  const state = params.get("state");
  if (!params.get("code")) return fail("failed", "no code");
  if (!states.length) return fail("expired", "no state cookie (expired or blocked)");
  if (!states.includes(state)) return fail("expired", "state not among recent attempts");
  setCookie(res, req, "frunk_oauth", "", 0);
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.get("code"),
      client_id: GOOGLE_ID,
      client_secret: GOOGLE_SECRET,
      redirect_uri: googleRedirectUri(req),
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.id_token) return fail("failed", `token exchange ${tokenRes.status} ${tokens.error || ""}`);
  // The ID token came straight from Google's token endpoint over TLS, so its
  // claims can be read directly; still check it was issued for this app.
  const claims = jwtPart(tokens.id_token.split(".")[1]);
  if (claims.aud !== GOOGLE_ID || !GOOGLE_ISSUERS.includes(claims.iss)) {
    return fail("failed", `bad token aud/iss ${claims.aud} ${claims.iss}`);
  }
  const result = accounts.signInWithGoogle(googleUser(claims), readSites());
  if (result.error) return fail(result.code, `${claims.email}: ${result.error}`);
  console.log(`Google sign-in: ${result.user.email}`);
  startSession(res, req, result.user, "google");
  redirect(res, "/");
}

const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const jwtPart = (part) => JSON.parse(Buffer.from(part, "base64url").toString());
const googleUser = (claims) => ({
  sub: claims.sub,
  email: claims.email,
  emailVerified: claims.email_verified === true || claims.email_verified === "true",
  name: claims.name,
  picture: claims.picture,
});

// ---------- Google One Tap (ID token posted by Google's script) ----------
// Unlike the redirect flow, this token arrives from the browser, so its
// signature is checked against Google's published keys.
let googleKeys = { keys: new Map(), expires: 0, fetching: null };

async function googleKey(kid) {
  if (googleKeys.keys.has(kid) && Date.now() < googleKeys.expires) return googleKeys.keys.get(kid);
  googleKeys.fetching ||= (async () => {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/certs", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Google keys HTTP ${res.status}`);
    const maxAge = Number((/max-age=(\d+)/.exec(res.headers.get("cache-control") || "") || [])[1] || 3600);
    const keys = new Map();
    for (const jwk of (await res.json()).keys || []) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
    googleKeys = { keys, expires: Date.now() + maxAge * 1000, fetching: null };
  })().finally(() => (googleKeys.fetching = null));
  await googleKeys.fetching;
  return googleKeys.keys.get(kid);
}

async function verifyGoogleIdToken(token, nonce) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const header = jwtPart(parts[0]);
  const claims = jwtPart(parts[1]);
  if (header.alg !== "RS256") throw new Error(`unexpected alg ${header.alg}`);
  const key = await googleKey(header.kid);
  if (!key) throw new Error("unknown signing key");
  const signed = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
  if (!signed) throw new Error("bad signature");
  const now = Date.now() / 1000;
  if (claims.aud !== GOOGLE_ID) throw new Error("token is for another app");
  if (!GOOGLE_ISSUERS.includes(claims.iss)) throw new Error(`bad issuer ${claims.iss}`);
  if (!(claims.exp > now - 60) || claims.iat > now + 60) throw new Error("token expired");
  if (!nonce || claims.nonce !== nonce) throw new Error("nonce mismatch");
  return claims;
}

// A tile id from any list (default page or any user's), for icon lookups.
// trusted: the tile is on the admin-managed default page or an admin's own page,
// so its icon may be fetched from the server's private network.
function findSite(id, user) {
  const own = (user?.sites || []).find((s) => s.id === id);
  if (own) return { site: own, trusted: !!user.admin };
  const onDefault = readSites().find((s) => s.id === id);
  if (onDefault) return { site: onDefault, trusted: true };
  for (const u of accounts.allUsers()) {
    const site = u.sites.find((s) => s.id === id);
    if (site) return { site, trusted: !!u.admin };
  }
  return null;
}

function serveStatic(req, res, pathname) {
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 404, { error: "not found" });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: "not found" });
    const ext = path.extname(file);
    if (ext === ".html") {
      // __ORIGIN__: absolute URLs for the link-preview tags (iMessage needs them absolute)
      const origin = publicOrigin(req).replace(/[<>"&]/g, "");
      buf = Buffer.from(buf.toString().replaceAll("__V__", ASSET_VERSION).replaceAll("__ORIGIN__", origin));
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": MIME[ext] || "application/octet-stream",
      // ?v= is the build: that file never changes, so the car keeps it instead of
      // fetching the players (hls.js, JSMpeg, the decoder) again every few minutes.
      "cache-control": ext === ".html" ? "no-cache" : /[?&]v=/.test(req.url) ? "public, max-age=31536000, immutable" : "public, max-age=300",
    });
    res.end(buf);
  });
}

// ---------- Routes ----------
// Each route names who may call it ("anyone", "user", "admin", or "party": a
// signed-in account or a guest of the party in :code), checked in one place
// below, so where a route sits in the list never decides who can reach it.
// ":name" path segments arrive in params; handlers get { req, res, url, params,
// user, who }, who being the caller's identity in that party.
const routes = [];
function on(method, pattern, access, handler) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, key) => (keys.push(key), "([^/]+)"))}$`);
  routes.push({ method, re, keys, access, handler });
}

const publicUser = (user) => ({ name: user.name, email: user.email, admin: !!user.admin, avatarColor: user.avatarColor || null, password: !!user.password, picture: user.picture || null });
// Tiles sent to this person that they haven't acknowledged yet, minus any
// they've already removed from their page.
const sharedWith = (user) => (user.sharedTiles || [])
  .filter((s) => user.sites.some((x) => x.id === s.tile))
  .map(({ tile, name, from }) => ({ tile, name, from }));

// ---------- Sign-in ----------
on("GET", "/api/me", "anyone", ({ res, user }) => json(res, 200, {
  user: user && { ...publicUser(user), pickColor: !!user.pickColor, shared: sharedWith(user) },
  google: !!(GOOGLE_ID && GOOGLE_SECRET),
  googleClientId: GOOGLE_ID || undefined,
  plex: PLEX_SIGN_IN,
  version: APP_VERSION,
  build: BUILD,
  // In the car, a Plex tile offers FSP instead (Plex's own player stops when the car moves).
  fsp: FSP_PUBLIC && apps.byId("plex") ? { url: `${FSP_PUBLIC}/`, plexHosts: [...apps.byId("plex").hosts, "plex.tv", "watch.plex.tv"] } : undefined,
}));
on("GET", "/auth/google", "anyone", ({ req, res }) => {
  if (!GOOGLE_ID) return redirect(res, "/?signin_error=not_setup");
  const state = crypto.randomBytes(16).toString("base64url");
  // 30 min: phone 2-step prompts can take a while (resend, unlock, app opens first).
  const recent = String(cookies(req).frunk_oauth || "").split(".").filter(Boolean).slice(-4);
  setCookie(res, req, "frunk_oauth", [...recent, state].join("."), 30 * 60);
  return redirect(res, "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: GOOGLE_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  }));
});
on("GET", "/auth/google/callback", "anyone", ({ req, res, url }) => googleCallback(req, res, url.searchParams));
on("POST", "/api/google/nonce", "anyone", ({ req, res }) => {
  // One Tap: a fresh nonce, also kept in a cookie, so a captured token can't be replayed.
  if (!GOOGLE_ID) return json(res, 404, { error: "Google sign-in isn't set up." });
  const nonce = crypto.randomBytes(16).toString("base64url");
  setCookie(res, req, "frunk_gnonce", nonce, 10 * 60);
  return json(res, 200, { nonce });
});
on("POST", "/api/google/onetap", "anyone", async ({ req, res }) => {
  const { credential } = (await readBody(req)) || {};
  const nonce = cookies(req).frunk_gnonce;
  setCookie(res, req, "frunk_gnonce", "", 0);
  let claims;
  try {
    claims = await verifyGoogleIdToken(credential, nonce);
  } catch (err) {
    console.warn(`Google One Tap failed (${clientIp(req)}): ${err.message}`);
    return json(res, 401, { error: "Google sign-in failed, try again." });
  }
  const result = accounts.signInWithGoogle(googleUser(claims), readSites());
  if (result.error) return json(res, 403, { error: result.error });
  console.log(`Google One Tap sign-in: ${result.user.email}`);
  startSession(res, req, result.user, "google");
  return json(res, 200, { ok: true });
});
on("GET", "/auth/plex", "anyone", async ({ req, res }) => {
  if (!PLEX_SIGN_IN) return redirect(res, "/?signin_error=plex_not_setup");
  const ip = clientIp(req);
  if (overLimit(plexStarts, ip, 20)) return redirect(res, "/?signin_error=plex_busy");
  noteAttempt(plexStarts, ip);
  try {
    const id = crypto.randomBytes(24).toString("base64url");
    const { id: pinId, url } = await apps.byId("plex").link.startWeb(`${publicOrigin(req)}/auth/plex/callback`);
    keepPlexPin(req, res, "web", id, pinId);
    return redirect(res, url);
  } catch (err) {
    console.warn(`Plex sign-in couldn't start: ${err.message}`);
    return redirect(res, "/?signin_error=plex_failed");
  }
});
on("GET", "/auth/plex/callback", "anyone", async ({ req, res }) => {
  const pin = PLEX_SIGN_IN && plexPin(req, "web");
  if (!pin) return redirect(res, "/?signin_error=plex_expired");
  const r = await finishPlex(req, res, "web", pin);
  if (!r) return redirect(res, "/?signin_error=plex_cancelled");
  return redirect(res, r.ok ? "/" : `/?signin_error=${r.code}`);
});
// The 4-character code: start, then poll until it's entered at plex.tv/link.
on("POST", "/api/plex/code", "anyone", async ({ req, res }) => {
  if (!PLEX_SIGN_IN) return json(res, 404, { error: "Plex Sign-In Isn't Set Up" });
  const ip = clientIp(req);
  if (overLimit(plexStarts, ip, 20)) return json(res, 429, { error: "Too Many Attempts, Try Again Later" });
  noteAttempt(plexStarts, ip);
  try {
    const pin = await apps.byId("plex").link.start();
    keepPlexPin(req, res, "code", crypto.randomBytes(24).toString("base64url"), pin.id);
    return json(res, 200, { code: pin.code, link: `https://plex.tv/link?pin=${encodeURIComponent(pin.code)}`, expiresIn: PLEX_PIN_MS / 1000 });
  } catch (err) {
    console.warn(`Plex sign-in couldn't start: ${err.message}`);
    return json(res, 502, { error: "Couldn't Reach Plex" });
  }
});
on("GET", "/api/plex/code", "anyone", async ({ req, res }) => {
  const pin = PLEX_SIGN_IN && plexPin(req, "code");
  if (!pin) return json(res, 200, { status: "expired" });
  const r = await finishPlex(req, res, "code", pin);
  return json(res, 200, !r ? { status: "waiting" } : r.ok ? { status: "approved" } : { status: "failed", code: r.code });
});
on("POST", "/api/login", "anyone", async ({ req, res }) => {
  const ip = clientIp(req);
  if (overLimit(failures, ip, 10)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
  const { email, password } = (await readBody(req)) || {};
  const found = await accounts.signInWithPassword(email, password);
  if (!found) {
    noteAttempt(failures, ip);
    return json(res, 401, { error: "Wrong email or password." });
  }
  startSession(res, req, found, "password");
  return json(res, 200, { ok: true });
});
on("POST", "/api/logout", "anyone", ({ req, res }) => {
  accounts.endSession(cookies(req)[COOKIE]);
  setCookie(res, req, COOKIE, "", 0);
  return json(res, 200, { ok: true });
});
on("GET", "/api/invite/:token", "anyone", ({ res, params }) => {
  const invite = accounts.findInvite(params.token);
  if (!invite) return json(res, 404, { error: "This invite link has expired or was already used." });
  return json(res, 200, { email: invite.email, existing: !!accounts.byEmail(invite.email) });
});
on("POST", "/api/signup", "anyone", async ({ req, res }) => {
  const { token, name, password, avatarColor } = (await readBody(req)) || {};
  const result = await accounts.acceptInvite(String(token || ""), { name, password: String(password || ""), avatarColor }, readSites());
  if (result.error) return json(res, 400, { error: result.error });
  startSession(res, req, result.user, "invite");
  return json(res, 200, { ok: true });
});
// Checked again whenever Frunk comes back on screen, so a tile sent meanwhile shows up.
on("GET", "/api/me/shared", "user", ({ res, user }) => json(res, 200, { shared: sharedWith(user) }));
on("POST", "/api/me/shared/ack", "user", ({ res, user }) => {
  accounts.ackSharedTiles(user);
  return json(res, 200, { ok: true });
});
// Change their password (accounts that sign in with email and password). Wrong current passwords count
// toward the same limit as sign-in.
on("PUT", "/api/me/password", "user", async ({ req, res, user }) => {
  const ip = clientIp(req);
  if (overLimit(failures, ip, 10)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
  const r = await accounts.changePassword(user, (await readBody(req)) || {}, cookies(req)[COOKIE]);
  if (r.wrong) noteAttempt(failures, ip);
  return r.error ? json(res, 400, { error: r.error }) : json(res, 200, { ok: true });
});
// Where they're signed in; sign one out, or every other one.
on("GET", "/api/me/sessions", "user", ({ req, res, user }) => json(res, 200, { sessions: accounts.sessionsOf(user.id, cookies(req)[COOKIE]) }));
on("DELETE", "/api/me/sessions", "user", ({ req, res, user }) => { accounts.endOtherSessions(user.id, cookies(req)[COOKIE]); return json(res, 200, { ok: true }); });
on("DELETE", "/api/me/sessions/:id", "user", ({ res, params, user }) => (accounts.endSessionById(user.id, params.id) ? json(res, 200, { ok: true }) : json(res, 404, { error: "Already signed out." })));
on("PUT", "/api/me", "user", async ({ req, res, user }) => {
  const body = (await readBody(req)) || {};
  if ("name" in body && !accounts.setName(user, body.name)) return json(res, 400, { error: "Enter a name." });
  if ("avatarColor" in body && !accounts.setAvatarColor(user, body.avatarColor)) return json(res, 400, { error: "Pick a color like #3e6ae1." });
  return json(res, 200, publicUser(user));
});

// ---------- Tiles ----------
on("GET", "/api/sites", "anyone", async ({ res, user }) => json(res, 200, await withBrands(user ? user.sites : readSites())));
on("GET", "/api/default", "anyone", async ({ res }) => json(res, 200, await withBrands(readSites())));
// ?fresh=<tile id>: the tile just edited; its own icon is fetched again before answering.
const freshIcon = async (sites, url, trusted) => {
  const site = sites.find((s) => s.id === url.searchParams.get("fresh"));
  const art = site && artFor(site);
  if (site && (!art || art.src?.startsWith("/api/icon/"))) await refreshIcon(site, trusted);
};
on("PUT", "/api/sites", "user", async ({ req, res, url, user }) => {
  const sites = validSites(await readBody(req));
  if (!sites) return json(res, 400, { error: "invalid site list" });
  accounts.setSites(user, sites);
  await freshIcon(sites, url, !!user.admin);
  return json(res, 200, await withBrands(sites));
});
on("PUT", "/api/default", "admin", async ({ req, res, url }) => {
  const sites = validSites(await readBody(req));
  if (!sites) return json(res, 400, { error: "invalid site list" });
  writeSites(sites);
  await freshIcon(sites, url, true);
  return json(res, 200, await withBrands(sites));
});
on("GET", "/api/preview", "anyone", async ({ res, url }) => {
  // Thumbnails for the Logo picker; only URLs logoOptions just offered.
  const u = url.searchParams.get("u");
  if (!previewable.has(u)) return json(res, 404, { error: "no image" });
  const key = `offered ${previewable.get(u) ? "private" : "public"} ${u}`;
  let img = previewCache.get(key);
  if (img === undefined) {
    img = await fetchImage(u, previewable.get(u)).catch(() => null);
    previewCache.set(key, img);
  }
  if (!img) return json(res, 404, { error: "no image" });
  return sendImage(res, img.type, img.buf, "private, max-age=3600");
});
on("GET", "/api/preview-url", "user", async ({ res, url, user }) => {
  // Live preview of an Icon URL typed in the edit box (signed-in users only):
  // proxied so the page can sample its colors for the Auto card color.
  const u = url.searchParams.get("u") || "";
  if (!/^https?:\/\//i.test(u)) return json(res, 400, { error: "invalid url" });
  const key = `${user.admin ? "admin" : "user"} ${u}`; // admins may see private addresses
  let img = previewCache.get(key);
  if (img === undefined) {
    img = await fetchImage(u, !!user.admin).catch(() => null);
    previewCache.set(key, img);
  }
  if (!img) return json(res, 404, { error: "no image" });
  return sendImage(res, img.type, img.buf, "private, max-age=3600");
});
on("GET", "/api/dash/:name", "anyone", async ({ res, params: { name } }) => {
  const svg = dashNames?.has(name) && (await cachedSvg(DI_DIR, name, `${DI_BASE}/svg/${name}.svg`).catch(() => null));
  if (!svg) return json(res, 404, { error: "no logo" });
  return sendImage(res, "image/svg+xml", svg, "public, max-age=604800");
});
on("GET", "/api/logo/:slug", "anyone", async ({ res, params: { slug } }) => {
  const svg = brands && brands.has(slug) && (await cachedSvg(LOGO_DIR, slug, `${SI_BASE}/icons/${slug}.svg`).catch(() => null));
  if (!svg) return json(res, 404, { error: "no logo" });
  return sendImage(res, "image/svg+xml", svg, "public, max-age=604800");
});
on("GET", "/api/icon/:id", "anyone", async ({ res, params, user }) => {
  // Only icons for saved tiles, so this can't be used to fetch arbitrary URLs.
  const found = findSite(params.id, user);
  const icon = found && (await getIcon(found.site, found.trusted));
  if (!icon) return json(res, 404, { error: "no icon" });
  return sendImage(res, icon.type, icon.buf, "public, max-age=86400");
});
on("POST", "/api/logo-options", "user", async ({ req, res, user }) => {
  const body = (await readBody(req)) || {};
  try {
    return json(res, 200, await logoOptions(String(body.name || ""), new URL(body.url).href, !!user.admin));
  } catch {
    return json(res, 400, { error: "invalid url" });
  }
});

// ---------- Sign in with your phone ----------
// Car side (signed out): get a code, then poll until a phone answers.
on("POST", "/api/pair/start", "anyone", ({ req, res }) => {
  const ip = clientIp(req);
  if (overLimit(pairStarts, ip, 20)) return json(res, 429, { error: "Too many attempts. Try again later." });
  noteAttempt(pairStarts, ip);
  const id = crypto.randomBytes(24).toString("base64url");
  const code = newPairCode();
  pairs.set(id, { code, created: Date.now(), status: "pending", userId: null });
  return json(res, 200, { id, code, link: `${publicOrigin(req)}/?pair=${code}`, expiresIn: PAIR_MS / 1000 });
});
on("GET", "/api/pair/poll/:id", "anyone", ({ req, res, params: { id } }) => {
  const p = pairs.get(id);
  if (!p || Date.now() - p.created > PAIR_MS) {
    pairs.delete(id);
    return json(res, 200, { status: "expired" });
  }
  if (p.status === "approved") {
    pairs.delete(id);
    const approver = accounts.allUsers().find((u) => u.id === p.userId);
    if (!approver) return json(res, 200, { status: "expired" });
    startSession(res, req, approver, "phone");
    console.log(`Phone sign-in: ${approver.email}`);
    return json(res, 200, { status: "approved" });
  }
  if (p.status === "denied") pairs.delete(id);
  return json(res, 200, { status: p.status });
});
// Phone side (signed in): approve or turn down the code shown on the car.
for (const [action, status] of [["approve", "approved"], ["deny", "denied"]]) {
  on("POST", `/api/pair/${action}`, "user", async ({ req, res, user }) => {
    const p = findPair(((await readBody(req)) || {}).code);
    if (!p || p.status !== "pending") return json(res, 404, { error: "That code has expired. Start again on the car." });
    p.status = status;
    p.userId = user.id;
    return json(res, 200, { ok: true });
  });
}

// ---------- Admin: people + invites ----------
const inviteLink = (req, invite) => ({ ...invite, link: `${publicOrigin(req)}/?invite=${invite.token}` });
// Email a new or renewed invite; the reply says whether that worked.
async function sendInvite(req, res, user, invite) {
  const withLink = inviteLink(req, invite);
  const emailError = await emailInvite(invite, withLink.link, user);
  return json(res, 200, { ...withLink, emailed: !emailError, emailError: emailError || undefined });
}
on("GET", "/api/admin/people", "admin", ({ req, res, url, user }) => {
  const p = accounts.people();
  // ?tile=<one of the admin's tiles>: who already has it (Send shows them checked).
  const site = user.sites.find((s) => s.id === url.searchParams.get("tile"));
  if (site) for (const u of p.users) u.has = !!userById(u.id)?.sites.some((s) => s.url === site.url);
  return json(res, 200, { ...p, email: !!mailer }); // (invite links aren't kept, only their hashes)
});
// Forgot password: a reset link by email, for an account that signs in with a password.
// The same answer whether or not there's such an account; at most one link per email
// every 15 minutes.
on("POST", "/api/forgot", "anyone", async ({ req, res }) => {
  const ip = clientIp(req);
  if (overLimit(forgotten, ip, 5)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
  noteAttempt(forgotten, ip);
  if (!mailer) return json(res, 200, { ok: false, noEmail: true });
  const user = accounts.byEmail(((await readBody(req)) || {}).email);
  if (user?.password && !accounts.isBlocked(user) && !forgotSent.has(user.email)) {
    forgotSent.set(user.email, Date.now());
    const invite = accounts.createInvite(user.email, []);
    if (invite) void emailInvite(invite, inviteLink(req, invite).link, null);
  }
  return json(res, 200, { ok: true });
});
on("POST", "/api/admin/invites", "admin", async ({ req, res, user }) => {
  const { email, tiles } = (await readBody(req)) || {};
  // Tile ids from the admin's own page; copies go into the invite.
  const picked = Array.isArray(tiles) ? user.sites.filter((t) => tiles.includes(t.id)) : [];
  // Already on Frunk: the picked tiles go straight onto their page, as with Send (an
  // invite's tiles only start a new account). No reset link they didn't ask for.
  const existing = accounts.byEmail(email);
  if (existing && picked.length) {
    const result = { existing: true, email: existing.email, sent: [], had: [], full: [] };
    for (const site of picked) result[giveTile(user, site, existing)].push(site.name);
    return json(res, 200, result);
  }
  const invite = accounts.createInvite(email, picked);
  if (!invite) return json(res, 400, { error: "That doesn't look like an email address." });
  accounts.setBlocked(invite.email, false); // invited: wanted again
  return sendInvite(req, res, user, invite);
});
on("POST", "/api/admin/invites/:id/renew", "admin", ({ req, res, params, user }) => {
  // Expired invite -> fresh 14-day link (same email + tiles), emailed again.
  const invite = accounts.renewInvite(params.id);
  if (!invite) return json(res, 404, { error: "That invite no longer exists." });
  return sendInvite(req, res, user, invite);
});
// Send it again: a fresh link by email (only hashes are kept, so it can't be the old one).
on("POST", "/api/admin/invites/:id/resend", "admin", async ({ req, res, params, user }) => {
  const invite = accounts.renewInvite(params.id);
  if (!invite) return json(res, 404, { error: "That invite no longer exists." });
  const emailError = await emailInvite(invite, inviteLink(req, invite).link, user);
  return emailError ? json(res, 502, { error: `Couldn't send: ${emailError}` }) : json(res, 200, { ok: true });
});
on("DELETE", "/api/admin/invites/:id", "admin", ({ res, params }) => {
  accounts.deleteInvite(params.id);
  return json(res, 200, { ok: true });
});
on("DELETE", "/api/admin/users/:id", "admin", ({ res, params }) => {
  if (!accounts.deleteUser(params.id)) return json(res, 400, { error: "Can't remove that account." });
  return json(res, 200, { ok: true });
});
// Block (or unblock) an email: someone with an account, or someone who hasn't joined yet.
on("POST", "/api/admin/blocked", "admin", async ({ req, res }) => {
  const { email, blocked } = (await readBody(req)) || {};
  if (!accounts.setBlocked(email, blocked !== false)) return json(res, 400, { error: "Enter the Email of Someone Who Isn't an Admin" });
  return json(res, 200, { ok: true });
});
// Copy one of the admin's own tiles onto other people's pages, at the end.
// Anyone who already has a tile for that address is skipped (had), as is a
// page already at the 200-tile limit (full). Each person is told the next time
// they're on Frunk's home screen.
on("POST", "/api/admin/send-tile", "admin", async ({ req, res, user }) => {
  const { tile, to } = (await readBody(req)) || {};
  const site = user.sites.find((s) => s.id === tile);
  if (!site) return json(res, 400, { error: "That tile isn't on your page." });
  if (!Array.isArray(to) || !to.length) return json(res, 400, { error: "Pick who to send it to." });
  const result = { sent: [], had: [], full: [] };
  for (const id of new Set(to)) {
    const target = userById(id);
    if (!target || target.id === user.id) continue;
    result[giveTile(user, site, target)].push(target.name || target.email);
  }
  return json(res, 200, result);
});
// One of the admin's tiles onto someone's page (Send, or Invite for someone already on
// Frunk): "sent", or "had" (a tile for that address already) or "full" (200 tiles).
// The same site counts as had whatever the path (plex…/ and plex…/web); if theirs
// didn't come from an admin, it now does, so it lets them in like a sent one.
function giveTile(admin, site, target) {
  const origin = (u) => { try { return new URL(u).origin.toLowerCase(); } catch { return u; } };
  const had = target.sites.find((s) => origin(s.url) === origin(site.url));
  if (had) {
    accounts.grantTile(target, had.id, admin.id);
    return "had";
  }
  if (target.sites.length >= 200) return "full";
  // From an admin: it carries a grant (Frunk Access), whatever the admin's own tile had.
  const { grant: _own, ...plain } = site;
  const copy = { ...plain, id: crypto.randomUUID(), grant: accounts.grantStamp(admin.id) };
  accounts.addSharedTile(target, copy, { tile: copy.id, name: site.name, from: admin.name || admin.email, at: Date.now() });
  parties.notify(target.id, { type: "shared" }); // on their screen now, not at their next refresh
  return "sent";
}

// ---------- Frunk Access (access.js, docs/frunk-access.md) ----------
// Other apps ask whether an email may sign in: yes when that person has a tile for the
// app that an admin gave them. The admin connects each app and gets its key once.
on("GET", "/api/admin/access", "admin", ({ res }) => {
  const counts = access.counts(accounts.allUsers());
  return json(res, 200, access.list().map((a) => ({ ...a, people: counts[a.id] || 0 })));
});
on("POST", "/api/admin/access", "admin", async ({ req, res }) => {
  const { name, address } = (await readBody(req)) || {};
  const r = access.add(name, address);
  return r.error ? json(res, 400, { error: r.error }) : json(res, 200, r);
});
on("POST", "/api/admin/access/:id/rekey", "admin", ({ res, params }) => {
  const r = access.rekey(params.id);
  return r ? json(res, 200, r) : json(res, 404, { error: "No such app." });
});
on("PUT", "/api/admin/access/:id", "admin", async ({ req, res, params }) => {
  const r = access.rename(params.id, ((await readBody(req)) || {}).name);
  return r ? json(res, 200, r) : json(res, 400, { error: "Give it a name." });
});
on("DELETE", "/api/admin/access/:id", "admin", ({ res, params }) => json(res, 200, { ok: access.remove(params.id) }));
const accessCalls = new Map(); // key hash or IP -> { n, since }
on("POST", "/api/access/check", "anyone", async ({ req, res }) => {
  const key = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const who = crypto.createHash("sha256").update(key || clientIp(req)).digest("hex");
  const c = accessCalls.get(who);
  if (c && Date.now() - c.since < 60_000 && c.n >= 120) return json(res, 429, { error: "Too many checks." });
  accessCalls.set(who, c && Date.now() - c.since < 60_000 ? { ...c, n: c.n + 1 } : { n: 1, since: Date.now() });
  if (accessCalls.size > 5000) accessCalls.clear();
  const app = access.appForKey(key);
  if (!app) {
    await new Promise((r) => setTimeout(r, 500)); // a wrong key learns nothing quickly
    return json(res, 401, { error: "Unknown app key." });
  }
  const { email } = (await readBody(req)) || {};
  return json(res, 200, access.check(app, email, accounts.allUsers().filter((u) => !accounts.isBlocked(u))));
});

// ---------- Watch Party ----------
// What a host can play: their connected apps (on servers named in the
// environment, see apps.js) and, for admins, a public test video.
// hosts: tile hostnames that count as that app on the home screen.
const TEST_STREAM_ORIGIN = "https://test-streams.mux.dev";
const TEST_SOURCE = { id: "test", name: "Test video", hosts: [] };
const TEST_ITEMS = [{ id: "bbb", title: "Big Buck Bunny", subtitle: "Test stream", kind: "video", src: `${TEST_STREAM_ORIGIN}/x36xhzz/x36xhzz.m3u8` }];
const apps = createApps(process.env);
const userById = (id) => accounts.allUsers().find((u) => u.id === id) || null;
// An app's key for this person; FSP uses their Plex one (apps.js createFsp).
const tokenFor = (userId, appId) => userById(userId)?.apps?.[apps.connectionOf(appId)]?.token || null;
// The picker's tab icon for an app.
const sourceIcon = (a) => (a.icon ? `/api/party/source-icon/${a.id}` : a.dash ? `/api/dash/${a.dash}` : null);
const parties = createParties({
  sourcesFor(userId) {
    const user = userById(userId);
    if (!user) return [];
    const connected = apps.list.filter((a) => user.apps?.[apps.connectionOf(a.id)]).map((a) => ({ id: a.id, name: a.name, hosts: a.hosts, icon: sourceIcon(a) }));
    return [...connected, ...(user.admin ? [TEST_SOURCE] : [])];
  },
  async browse(userId, sourceId, q, folder) {
    if (sourceId === TEST_SOURCE.id) return TEST_ITEMS.map(({ src, ...item }) => item);
    return apps.byId(sourceId).browse(tokenFor(userId, sourceId), q, folder);
  },
  async start(userId, sourceId, itemId) {
    if (sourceId === TEST_SOURCE.id) {
      const item = TEST_ITEMS.find((i) => i.id === itemId);
      if (!item) throw new Error("That isn't available.");
      return item;
    }
    return apps.byId(sourceId).start(tokenFor(userId, sourceId), itemId);
  },
  art: (userId, sourceId, itemId, opts) => apps.byId(sourceId)?.art(tokenFor(userId, sourceId), itemId, opts) ?? null,
  person: (userId) => {
    const u = userById(userId);
    return u && { name: u.name || u.email, color: u.avatarColor || null };
  },
  carFor: (sourceId, kind) => !!apps.byId(sourceId)?.car && kind === "video",
});

// ---------- Watch Party in the car ----------
// The Tesla pauses any <video> while driving, so with FSP_URL set, a Plex party
// plays in the car through FSP instead: it turns the title into H.264 (or MPEG-1)
// that public/car.js draws on a canvas, one stream per party shared by every car in
// it. Frunk asks with the host's own Plex key, as for the regular stream.
const partner = apps.partner;

// Connected apps: each person's own account on the configured servers, by
// pasting a key ("key") or entering a code at the app's own site ("link").
on("GET", "/api/apps", "user", ({ res, user }) => json(res, 200, apps.connections.map((a) => ({
  id: a.id, name: a.name, connect: a.connect, help: a.help || null, linkAt: a.linkAt || null, host: a.hosts[0],
  connected: !!user.apps?.[a.id], account: user.apps?.[a.id]?.account || null,
}))));
const appError = (app, err) => (err.status === 401 ? err.message : /^That /.test(err.message) ? err.message : `Couldn't reach ${app.name}.`);
on("PUT", "/api/apps/:id", "user", async ({ req, res, params, user }) => {
  const app = apps.byId(params.id);
  if (!app || app.connect !== "key") return json(res, 404, { error: "That app isn't set up on this Frunk." });
  const token = String(((await readBody(req)) || {}).token || "").trim();
  if (!token || token.length > 4096) return json(res, 400, { error: "Paste your key first." });
  try {
    const conn = await app.connectKey(token);
    accounts.setApp(user, app.id, conn);
    return json(res, 200, { connected: true, account: conn.account });
  } catch (err) {
    return json(res, 400, { error: appError(app, err) });
  }
});
// Linking: start gets a code to enter at the app's site; the page then polls.
const links = new Map(); // `${userId} ${appId}` -> { pinId, created }
on("POST", "/api/apps/:id/link", "user", async ({ res, params, user }) => {
  const app = apps.byId(params.id);
  if (!app || app.connect !== "link") return json(res, 404, { error: "That app isn't set up on this Frunk." });
  try {
    const pin = await app.link.start();
    links.set(`${user.id} ${app.id}`, { pinId: pin.id, created: Date.now() });
    return json(res, 200, { code: pin.code });
  } catch (err) {
    return json(res, 502, { error: appError(app, err) });
  }
});
on("GET", "/api/apps/:id/link", "user", async ({ res, params, user }) => {
  const app = apps.byId(params.id);
  const key = `${user.id} ${params.id}`;
  const pending = links.get(key);
  if (!app || !pending || Date.now() - pending.created > 15 * 60_000) {
    links.delete(key);
    return json(res, 200, { status: "expired" });
  }
  try {
    const conn = await app.link.check(pending.pinId);
    if (!conn) return json(res, 200, { status: "waiting" });
    links.delete(key);
    accounts.setApp(user, app.id, conn);
    return json(res, 200, { status: "connected", account: conn.account });
  } catch (err) {
    links.delete(key);
    return json(res, 200, { status: "failed", error: appError(app, err) });
  }
});
on("DELETE", "/api/apps/:id", "user", ({ res, params, user }) => {
  accounts.setApp(user, params.id, null);
  return json(res, 200, { ok: true });
});

// Party routes take "party" access where guests may call them too, with who
// as the caller's identity; hosting, choosing and settings need an account.
const GUEST_COOKIE = "frunk_guest";
const guestStarts = new Map(); // ip -> { count, since }: guest joins and code lookups
on("GET", "/api/party/time", "anyone", ({ res }) => json(res, 200, { now: Date.now() }));
on("GET", "/api/party/sources", "user", ({ res, user }) => json(res, 200, parties.sourcesFor(user.id)));
on("GET", "/api/party/lobby", "user", ({ req, res, user }) => parties.watchLobby(req, res, user.id));
on("POST", "/api/party", "user", async ({ req, res, user }) => {
  if (!parties.canHost(user.id)) return json(res, 403, { error: "Connect an app that can host a Watch Party first." });
  const { mode, access, talk } = (await readBody(req)) || {};
  return json(res, 200, { code: parties.create(user.id, { mode, access, talk }) });
});
function joined(res, r) {
  if (!r) return json(res, 404, { error: "That party has ended." });
  if (r.error) return json(res, 403, { error: r.error });
  if (r.waiting) return json(res, 202, { waiting: true });
  return json(res, 200, r);
}
on("POST", "/api/party/:code/join", "party", async ({ req, res, params, who }) => {
  return joined(res, parties.join(params.code, who, ((await readBody(req)) || {}).member));
});
// Signed out: whose party this is and whether guests can come; then join as one.
on("GET", "/api/party/:code/info", "anyone", ({ req, res, params }) => {
  const ip = clientIp(req);
  if (overLimit(guestStarts, ip, 60)) return json(res, 429, { error: "Too many attempts. Try again later." });
  noteAttempt(guestStarts, ip);
  const info = parties.info(params.code);
  return info ? json(res, 200, info) : json(res, 404, { error: "No party with that code." });
});
on("POST", "/api/party/:code/guest", "anyone", async ({ req, res, params }) => {
  const ip = clientIp(req);
  if (overLimit(guestStarts, ip, 60)) return json(res, 429, { error: "Too many attempts. Try again later." });
  noteAttempt(guestStarts, ip);
  const guest = parties.addGuest(params.code, ((await readBody(req)) || {}).name);
  if (!guest || guest.error) return joined(res, guest);
  setCookie(res, req, GUEST_COOKIE, guest.token, 12 * 3600);
  return joined(res, parties.join(params.code, guest.id));
});
on("GET", "/api/party/:code/request", "party", ({ res, params, who }) => json(res, 200, { status: parties.requestStatus(params.code, who) }));
on("GET", "/api/party/:code/events/:member", "party", ({ req, res, params, who }) => {
  if (!parties.stream(params.code, params.member, who, req, res)) return json(res, 404, { error: "You're not in that party." });
});
on("GET", "/api/party/:code/sources/:member", "user", ({ res, params, user }) => {
  const sources = parties.sourcesOf(params.code, params.member, user.id);
  if (!sources) return json(res, 403, { error: "Only the host can choose what plays." });
  return json(res, 200, sources);
});
on("GET", "/api/party/:code/browse/:member", "user", async ({ res, url, params, user }) => {
  let items;
  try {
    items = await parties.browse(params.code, params.member, user.id, url.searchParams.get("source"),
      (url.searchParams.get("q") || "").trim().slice(0, 100), url.searchParams.get("in") || "");
  } catch (err) {
    return json(res, 502, { error: err.message });
  }
  if (!items) return json(res, 403, { error: "Only the host can choose what plays." });
  return json(res, 200, items);
});
// The playing stream's playlists and pieces, fetched from the host's app with
// the host's key. Names are aliases the stream handed out (apps.js), and
// playlists are rewritten so the player only ever asks here.
on("GET", "/api/party/:code/stream/:load/:file", "party", async ({ req, res, params, who }) => {
  const stream = parties.streamFor(params.code, who, params.load);
  let r;
  try {
    r = stream && (await stream.fetch(params.file, req.headers.range));
  } catch {
    return json(res, 502, { error: "The app didn't answer." });
  }
  if (!r) return json(res, 404, { error: "not found" });
  if (!r.ok) return json(res, r.status === 404 ? 404 : 502, { error: "not available" });
  const type = r.headers.get("content-type") || "application/octet-stream";
  if (/\.m3u8$/.test(params.file) || /mpegurl/i.test(type)) {
    const text = stream.rewrite(await r.text(), r.url);
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return res.end(text);
  }
  const headers = { "content-type": type, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" };
  for (const h of ["content-length", "content-range", "accept-ranges"]) if (r.headers.get(h)) headers[h] = r.headers.get(h);
  res.writeHead(r.status, headers);
  const body = Readable.fromWeb(r.body);
  req.on("close", () => body.destroy());
  body.pipe(res);
});
on("GET", "/api/party/:code/car/:load/info", "party", async ({ res, params, who }) => {
  const c = partner && parties.carFor(params.code, who, params.load);
  if (!c) return json(res, 404, { error: "not found" });
  let r;
  try {
    r = await partner.call(`/partner/info?id=${encodeURIComponent(c.id)}`, tokenFor(c.hostId, c.source));
  } catch {
    return json(res, 502, { error: "FSP didn't answer." });
  }
  if (!r.ok) return json(res, 502, { error: "FSP can't play this." });
  const { duration, fps, codecs } = await r.json();
  return json(res, 200, { duration, fps, codecs: Array.isArray(codecs) ? codecs : ["mpeg1"] });
});
// A party car's quiet note (car.js: after its first minute, and when it steps down),
// kept by FSP with its own for the owner's Car check page. One a minute per person.
const CAR_NOTE_FIELDS = ["why", "ua", "gpu", "tier", "cores", "decoder", "codec", "quality", "sourceFps", "fps", "seconds", "sound", "decodes", "soundLead", "waiting", "due", "decodeMs", "clockStalled"];
const carNotes = new Map(); // who -> last note time
on("POST", "/api/party/:code/car/:load/note", "party", async ({ req, res, params, who }) => {
  const c = partner && parties.carFor(params.code, who, params.load);
  if (!c) return json(res, 404, { error: "Nothing is playing in the car." });
  if (Date.now() - (carNotes.get(who) || 0) < 60_000) return json(res, 429, { error: "Too many notes." });
  carNotes.set(who, Date.now());
  if (carNotes.size > 500) for (const [k, t] of carNotes) if (Date.now() - t > 60_000) carNotes.delete(k);
  const body = (await readBody(req)) || {};
  const note = { user: userById(who)?.name || "Guest", item: c.id };
  for (const k of CAR_NOTE_FIELDS) {
    const v = body[k];
    if (typeof v === "string") note[k] = v.slice(0, 300);
    else if ((typeof v === "number" && Number.isFinite(v)) || v === null) note[k] = v;
  }
  try {
    await partner.call("/partner/note", tokenFor(c.hostId, c.source), { method: "POST", body: note, signal: AbortSignal.timeout(10_000) });
  } catch {}
  return json(res, 200, { ok: true });
});
on("GET", "/api/party/:code/car/:load/stream", "party", async ({ req, res, url, params, who }) => {
  const c = partner && parties.carFor(params.code, who, params.load);
  if (!c || !c.playing) return json(res, 404, { error: "not found" });
  // solo: a car that fell out of step gets its own catch-up stream instead of the shared one.
  const solo = /^[a-z0-9]{1,16}$/.test(url.searchParams.get("solo") || "") ? `:${url.searchParams.get("solo")}` : "";
  const ctl = new AbortController();
  req.on("close", () => ctl.abort());
  // What this car plays: H.264 (encoded on FSP's iGPU) or MPEG-1, at 360/480/720.
  const codec = url.searchParams.get("codec") === "h264" ? "h264" : "mpeg1";
  const quality = ["360", "480", "720"].includes(url.searchParams.get("q")) ? url.searchParams.get("q") : "720";
  const stretch = { id: c.id, key: c.segment + solo, pos: c.position.toFixed(2), codec, q: quality };
  // Straight from FSP when it has a public address: a ticket for this car's stream, and
  // the car follows the redirect to it, so Frunk passes no video on (it cost ~4% of a core
  // per car here). Otherwise, or if FSP has no ticket to give, Frunk passes it on itself.
  if (FSP_PUBLIC) {
    try {
      const t = await partner.call("/partner/ticket", tokenFor(c.hostId, c.source), { method: "POST", body: stretch, signal: AbortSignal.timeout(5000) });
      const { ticket } = t.ok ? await t.json() : {};
      if (ticket) {
        res.writeHead(302, { location: `${FSP_PUBLIC}/car/${encodeURIComponent(ticket)}`, "cache-control": "no-store" });
        return res.end();
      }
    } catch {}
  }
  const slow = setTimeout(() => ctl.abort(), 20_000); // only until FSP starts answering
  let r;
  try {
    r = await partner.call(`/partner/party?${new URLSearchParams(stretch)}`, tokenFor(c.hostId, c.source), { signal: ctl.signal });
  } catch {
    return res.headersSent || json(res, 502, { error: "FSP didn't answer." });
  } finally {
    clearTimeout(slow);
  }
  if (!r.ok) {
    if (r.status === 429) return json(res, 429, { error: "Too many people are watching through FSP right now." });
    return json(res, 502, { error: "FSP can't play this." });
  }
  res.writeHead(200, {
    "content-type": "video/mp2t", "cache-control": "no-store", "x-content-type-options": "nosniff",
    "x-accel-buffering": "no", "x-stream-pos": r.headers.get("x-stream-pos") || "0", "x-stream-q": r.headers.get("x-stream-q") || "",
  });
  const body = Readable.fromWeb(r.body);
  body.on("error", () => res.end());
  req.on("close", () => body.destroy());
  body.pipe(res);
});
// An app's own logo for the picker's tab (FSP's windshield), fetched once.
const sourceIcons = new Map(); // app id -> { type, buf }
on("GET", "/api/party/source-icon/:id", "anyone", async ({ res, params }) => {
  const app = apps.byId(params.id);
  if (!app || !app.icon) return json(res, 404, { error: "no icon" });
  let icon = sourceIcons.get(app.id);
  if (!icon) {
    try {
      const r = await fetch(app.icon, { signal: AbortSignal.timeout(10_000) });
      const type = r.ok && (r.headers.get("content-type") || "").split(";")[0];
      if (/^image\/(svg\+xml|png|webp)$/.test(type)) sourceIcons.set(app.id, (icon = { type, buf: Buffer.from(await r.arrayBuffer()) }));
    } catch {}
  }
  if (!icon) return json(res, 404, { error: "no icon" });
  return sendImage(res, icon.type, icon.buf, "public, max-age=86400");
});
on("GET", "/api/party/:code/art/:source/:item", "party", async ({ res, url, params, who }) => {
  let r;
  try {
    const shape = ["poster", "wide", "square"].includes(url.searchParams.get("shape")) ? url.searchParams.get("shape") : "square";
    const img = url.searchParams.get("img") === "art" ? "art" : "thumb";
    r = await parties.artFor(params.code, who, params.source, decodeURIComponent(params.item), { shape, img });
  } catch {}
  const type = r && r.ok && r.headers.get("content-type");
  if (!type || !/^image\/(png|jpeg|webp|gif|avif)/.test(type)) return json(res, 404, { error: "no art" });
  return sendImage(res, type, Buffer.from(await r.arrayBuffer()), "private, max-age=86400");
});
for (const [action, access] of [["control", "party"], ["chat", "party"], ["talk", "party"], ["settings", "user"], ["answer", "user"], ["remove", "user"]]) {
  on("POST", `/api/party/:code/${action}`, access, async ({ req, res, params, who, user }) => {
    const body = (await readBody(req)) || {};
    const error = await parties[action](params.code, body.member, who || user.id, body);
    return error ? json(res, 400, { error }) : json(res, 200, { ok: true });
  });
}
on("POST", "/api/party/:code/leave", "party", async ({ req, res, params, who }) => {
  parties.leave(params.code, ((await readBody(req)) || {}).member, who);
  return json(res, 200, { ok: true });
});
on("POST", "/api/party/:code/end", "user", ({ res, params, user }) => {
  const error = parties.end(params.code, user.id);
  return error ? json(res, 400, { error }) : json(res, 200, { ok: true });
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const { pathname } = url;
    const user = currentUser(req);

    // Mutating API calls must be JSON: blocks cross-site form posts (CSRF).
    if (pathname.startsWith("/api/") && req.method !== "GET" &&
        !String(req.headers["content-type"] || "").startsWith("application/json")) {
      return json(res, 415, { error: "expected JSON" });
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((key, i) => [key, m[i + 1]]));
      const who = r.access === "party" ? (user ? user.id : parties.guestId(params.code, cookies(req)[GUEST_COOKIE])) : null;
      if (r.access === "party" && !who) return json(res, 401, { error: "Join the party first." });
      if (!["anyone", "party"].includes(r.access) && !user) return json(res, 401, { error: "Sign in first." });
      if (r.access === "admin" && !user.admin) return json(res, 403, { error: "Admins only." });
      return await r.handler({ req, res, url, params, user, who });
    }

    if (pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    let file;
    try { file = decodeURIComponent(pathname); } catch { return json(res, 404, { error: "not found" }); }
    if (file === "/pair" || file === "/join") file = "/"; // short addresses for typing a code on a phone
    serveStatic(req, res, file);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: "server error" });
  }
});

loadBrands();
loadDashIcons();
// Storage first (with Postgres: connect and read it in), then the owner, then requests.
(async () => {
  await storeReady;
  await Promise.all([accounts.load(), access.load(), loadSites()]);
  accounts.ensureOwner(readSites());
  console.log(`Storage: ${storeReal.kind === "postgres" ? "Postgres" : `SQLite (${path.join(DATA_DIR, "frunk.db")})`}`);
  server.listen(PORT, onListening);
})().catch((err) => {
  console.error(`Couldn't start: ${err.stack || err.message}`);
  process.exit(1);
});
// Stopping (docker stop): what's still to be written goes out first.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, async () => {
    try { await Promise.all([accounts.flush(), access.flush(), sitesWrite]); } catch {}
    process.exit(0);
  });
}
function onListening() {
  const port = server.address().port; // PORT=0 picks a free one
  console.log(`Frunk listening on :${port}`);
  if (!process.env.FRUNK_OWNER_EMAIL) console.warn("FRUNK_OWNER_EMAIL isn't set — nobody is admin and nobody can be invited.");
  if (!GOOGLE_ID || !GOOGLE_SECRET) console.warn("GOOGLE_CLIENT_ID/SECRET aren't set — Google sign-in is off.");
  if (/^(1|true|yes|on)$/i.test((process.env.PLEX_SIGN_IN || "").trim()) && !PLEX_SIGN_IN) console.warn("PLEX_SIGN_IN needs PLEX_URL — Plex sign-in is off.");
  if (!mailer) console.warn("SMTP_* isn't set — invites won't be emailed (links are copied instead).");
  // First run (or Google not set up yet): give the owner a way in.
  const owner = process.env.FRUNK_OWNER_EMAIL && accounts.byEmail(process.env.FRUNK_OWNER_EMAIL);
  if (owner && !owner.password && !(owner.google && GOOGLE_ID)) {
    const invite = accounts.createInvite(owner.email); // a fresh link (only hashes are kept)
    if (invite) console.log(`Set the admin password here: ${PUBLIC_URL || `http://localhost:${port}`}/?invite=${invite.token}`);
    else console.warn(`FRUNK_OWNER_EMAIL (${owner.email}) isn't a full email address, so no sign-up link could be made. Use one like you@example.com.`);
  }
}

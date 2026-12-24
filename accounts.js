// Frunk accounts: invited users who sign in with Google or a password (and, with
// PLEX_SIGN_IN, anyone the Plex server is shared with), each with their own tile list. Kept in the database (db.js: SQLite in DATA_DIR, or Postgres).
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { laterWriter } = require("./db");

const scrypt = promisify(crypto.scrypt);

const SESSION_DAYS = 400; // keep the car signed in
const INVITE_DAYS = 14;
// OWASP's scrypt setting with 16 MiB of memory per hash (N=2^14, r=8, p=5).
const SCRYPT = { N: 2 ** 14, r: 8, p: 5, maxmem: 64 * 1024 * 1024 };
const LEGACY_SCRYPT = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// store: db.js's createDb(). Call load() before use.
function createAccounts({ dataDir, ownerEmail, store }) {
  const FILE = path.join(dataDir, "accounts.json");
  const owner = (ownerEmail || "").trim().toLowerCase();

  let db = { users: [], invites: [], sessions: {}, blocked: [] };
  const readFile = () => {
    try {
      return { users: [], invites: [], sessions: {}, blocked: [], ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      return null;
    }
  };
  // Older data, brought up to date: invites from before they were hashed (kept working,
  // as hashes from now on), and an early build's profile color (iconColor). True if
  // anything changed.
  function upgrade() {
    let changed = false;
    if (db.invites.some((i) => i.token)) {
      db.invites = db.invites.map(({ token, ...i }) => (token ? { ...i, hash: crypto.createHash("sha256").update(token).digest("hex") } : i));
      changed = true;
    }
    for (const u of db.users) {
      if (!u.iconColor) continue;
      u.avatarColor ||= u.iconColor;
      delete u.iconColor;
      changed = true;
    }
    return changed;
  }

  // ---------- Storage: the database (db.js) ----------
  const COLS = ["email", "name", "admin", "password", "google", "picture", "created"];
  const rows = () => ({
    users: { key: "id", rows: new Map(db.users.map((u) => {
      const data = Object.fromEntries(Object.entries(u).filter(([k]) => k !== "id" && !COLS.includes(k)));
      return [u.id, { id: u.id, email: u.email, name: u.name || null, admin: !!u.admin, password: u.password || null, google: u.google || null, picture: u.picture || null, created: u.created || null, data }];
    })) },
    sessions: { key: "hash", rows: new Map(Object.entries(db.sessions).map(([hash, { userId, expires, ...data }]) => [hash, { hash, user_id: userId, expires, data }])) },
    invites: { key: "email", rows: new Map(db.invites.map(({ email, hash, created, ...data }) => [email, { email, hash, created, data }])) },
    blocked: { key: "email", rows: new Map(db.blocked.map((b) => [b.email, { email: b.email, plex: b.plex || null }])) },
  });
  const writer = laterWriter(() => store.sync(rows()), "accounts");
  const save = () => writer.save();
  // Before anything else (server start): the database's rows, and the first time, what
  // an older version's accounts.json had.
  async function load() {
    const [users, sessions, invites, blocked] = await Promise.all([
      store.query("SELECT * FROM users"), store.query("SELECT * FROM sessions"), store.query("SELECT * FROM invites"),
      store.query("SELECT * FROM blocked"),
    ]);
    db = {
      users: users.rows.map((r) => {
        const u = { ...r.data, id: r.id, email: r.email, admin: r.admin };
        for (const k of ["name", "password", "google", "picture"]) if (r[k] !== null) u[k] = r[k];
        if (r.created) u.created = new Date(r.created).toISOString();
        return u;
      }),
      sessions: Object.fromEntries(sessions.rows.map((r) => [r.hash, { ...r.data, userId: r.user_id, expires: Number(r.expires) }])),
      invites: invites.rows.map((r) => ({ ...r.data, email: r.email, hash: r.hash, created: new Date(r.created).toISOString() })),
      blocked: blocked.rows.map((r) => ({ email: r.email, plex: r.plex })),
    };
    for (const [table, { rows: list }] of Object.entries(rows())) for (const [k, v] of list) store.remember(table, k, v);
    const file = !db.users.length && readFile();
    if (file) {
      db = file;
      upgrade();
      await store.sync(rows());
      fs.renameSync(FILE, `${FILE}.imported`);
      console.log(`[accounts] moved ${db.users.length} people from accounts.json into the database`);
    } else if (upgrade()) save();
  }
  const flush = () => writer.flush();

  const norm = (email) => String(email || "").trim().toLowerCase();
  const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
  const byEmail = (email) => db.users.find((u) => u.email === norm(email));
  const byId = (id) => db.users.find((u) => u.id === id);

  // ---------- Passwords (scrypt) ----------
  // Stored as scrypt$N$r$p$salt$hash. Older hashes (scrypt$salt$hash) used
  // Node's defaults and are upgraded the next time that person signs in.
  async function hashPassword(pw) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(pw, salt, 64, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("hex")}$${hash.toString("hex")}`;
  }
  function parseHash(stored) {
    const parts = String(stored || "").split("$");
    if (parts[0] !== "scrypt") return null;
    if (parts.length === 3) return { params: LEGACY_SCRYPT, salt: parts[1], hash: parts[2] };
    if (parts.length !== 6) return null;
    const [N, r, p] = parts.slice(1, 4).map(Number);
    if (![N, r, p].every(Number.isInteger) || N > 2 ** 20 || r > 32 || p > 16) return null;
    return { params: { N, r, p, maxmem: SCRYPT.maxmem }, salt: parts[4], hash: parts[5] };
  }
  async function checkPassword(pw, stored) {
    const h = parseHash(stored);
    if (!h || !h.salt || !h.hash) return false;
    const got = await scrypt(pw, Buffer.from(h.salt, "hex"), 64, h.params);
    const want = Buffer.from(h.hash, "hex");
    return want.length === got.length && crypto.timingSafeEqual(got, want);
  }
  const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$00$00`;

  // ---------- Users ----------
  function newUser({ email, name, sites }) {
    const user = {
      id: crypto.randomUUID(),
      email: norm(email),
      name: String(name || "").trim().slice(0, 60) || norm(email).split("@")[0],
      admin: norm(email) === owner,
      created: new Date().toISOString(),
      pickColor: true, // asked to pick a profile color on first sign-in
      // Fresh ids so icon lookups never confuse a user's tile with the default page's.
      sites: (sites || []).map((s) => ({ ...s, id: crypto.randomUUID() })),
    };
    db.users.push(user);
    db.invites = db.invites.filter((i) => i.email !== user.email);
    save();
    return user;
  }

  // The owner gets an account (with a copy of the current tiles) on first start,
  // so their setup is waiting when they first sign in with Google.
  function ensureOwner(defaultSites) {
    if (!owner) return;
    const existing = byEmail(owner);
    if (existing) {
      if (!existing.admin) { existing.admin = true; save(); }
      return;
    }
    newUser({ email: owner, sites: defaultSites });
  }

  // Who may sign in with Google: the owner, existing members, and anyone with a
  // live (not expired, not cancelled) invite.
  const isAllowed = (email) => norm(email) === owner || !!byEmail(email) || !!pendingInvite(email);

  // ---------- Blocked people ----------
  // Blocked by an admin: no way in, whatever they sign in with (with PLEX_SIGN_IN anyone on
  // the Plex server may join, so removing someone isn't enough). Kept by email, and by Plex
  // id once known; their account and tiles stay for when they're unblocked.
  const isBlocked = (user) => db.blocked.some((b) => b.email === user.email || (b.plex && b.plex === user.plex));
  function setBlocked(email, blocked) {
    email = norm(email);
    const user = byEmail(email);
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 254 || email === owner || user?.admin) return false;
    db.blocked = db.blocked.filter((b) => b.email !== email);
    if (blocked) {
      db.blocked.push({ email, plex: user?.plex || null });
      if (user) endUserSessions(user.id);
    }
    save();
    return true;
  }

  // ---------- Invites ----------
  // An invite allows Google sign-in for that email, and its link lets the person
  // set a password. A link for an existing user is a password reset.
  // tiles: copies of the inviter's tiles to add to the new account.
  //
  // Kept as { email, hash, created, tiles }: only the SHA-256 of the link's token, so a
  // copy of the data can't be used to set someone's password. The link itself goes out
  // once, when it's made (emailed, or shown to the admin). id: a piece of the hash, for
  // the admin's buttons.
  const expired = (i) => Date.now() - Date.parse(i.created) > INVITE_DAYS * 86_400_000;
  const withToken = (i, token) => ({ ...i, hash: undefined, id: i.hash.slice(0, 16), token });
  function createInvite(email, tiles = []) {
    email = norm(email);
    if (email.length > 254 || !/^[^@\s<>"(),;:\\[\]]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return null;
    db.invites = db.invites.filter((i) => i.email !== email);
    const token = crypto.randomBytes(18).toString("base64url");
    const invite = { email, hash: sha(token), created: new Date().toISOString() };
    if (tiles.length) invite.tiles = tiles.map(({ id, ...t }) => t);
    db.invites.push(invite);
    save();
    return withToken(invite, token);
  }
  function findInvite(token) {
    if (typeof token !== "string" || !token) return null;
    const invite = db.invites.find((i) => i.hash === sha(token));
    return invite && !expired(invite) ? invite : null;
  }
  function pendingInvite(email) {
    const invite = db.invites.find((i) => i.email === norm(email));
    return invite && !expired(invite) ? invite : null;
  }
  // A fresh link for an invite (same email and tiles; the old link stops working).
  function renewInvite(id) {
    const old = db.invites.find((i) => i.hash.slice(0, 16) === id);
    if (!old) return null;
    const token = crypto.randomBytes(18).toString("base64url");
    old.hash = sha(token);
    old.created = new Date().toISOString();
    save();
    return withToken(old, token);
  }
  function deleteInvite(id) {
    db.invites = db.invites.filter((i) => i.hash.slice(0, 16) !== id);
    save();
  }

  // A new account's tiles: the default page plus any from the invite. Both come from an
  // admin, so they carry a grant (Frunk Access: access.js).
  function startingTiles(email, defaultSites) {
    const invite = db.invites.find((i) => i.email === norm(email));
    const extra = invite?.tiles || [];
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
    const have = new Set(defaultSites.map((s) => host(s.url)));
    const by = byEmail(owner)?.id || "admin";
    return [...defaultSites, ...extra.filter((t) => !have.has(host(t.url)))].map((t) => ({ ...t, grant: grantStamp(by) }));
  }

  // ---------- Frunk Access grants ----------
  // A tile an admin gave someone carries grant: { by, at }. It's kept while the tile
  // still points at the same address (origin); edited elsewhere, or added by the person
  // themselves, a tile has none. The page can't set one: validSites drops it.
  const grantStamp = (by) => ({ by, at: new Date().toISOString() });
  const originOf = (u) => { try { return new URL(u).origin.toLowerCase(); } catch { return null; } };
  function keepGrants(oldSites, newSites) {
    const old = new Map(oldSites.map((s) => [s.id, s]));
    return newSites.map((s) => {
      const o = old.get(s.id);
      const { grant: _ignored, ...clean } = s;
      return o?.grant && originOf(o.url) === originOf(s.url) ? { ...clean, grant: o.grant } : clean;
    });
  }
  // Mark a tile they already have as given by an admin (Send of a tile they had).
  function grantTile(user, tileId, by) {
    const t = user.sites.find((s) => s.id === tileId);
    if (!t || t.grant) return false;
    t.grant = grantStamp(by);
    save();
    return true;
  }

  // ---------- Sign-in paths ----------
  function signInWithGoogle({ sub, email, emailVerified, name, picture }, defaultSites) {
    if (!emailVerified) return { error: "Your Google email isn't verified.", code: "unverified" };
    let user = db.users.find((u) => u.google === sub) || byEmail(email);
    if (isBlocked(user || { email: norm(email) })) return { error: "This Account Is Blocked on Frunk", code: "blocked" };
    if (!user) {
      if (!isAllowed(email)) return { error: `${email} hasn't been invited to Frunk.`, code: "not_invited" };
      user = newUser({ email, name, sites: startingTiles(email, defaultSites) });
    }
    if (!user.google) { user.google = sub; save(); }
    // Accounts made before their first Google sign-in (e.g. the owner) only have the
    // email's first part as a name; use the real one from Google.
    if (name && user.name === user.email.split("@")[0]) { user.name = String(name).trim().slice(0, 60); save(); }
    // Their Google profile photo (the account circle), kept current at each Google sign-in.
    const pic = /^https:\/\/lh3\.googleusercontent\.com\/[\w\-./=?&%]+$/.test(String(picture || "")) ? String(picture).slice(0, 500) : "";
    if (pic && user.picture !== pic) { user.picture = pic; save(); }
    return { user };
  }

  // Sign in with Plex (PLEX_SIGN_IN): who is a Plex account that can see the server
  // (apps.js link.check), so no invite is needed. Accounts are matched by Plex id, then by
  // email: only one Plex has confirmed, or anyone could claim someone's account by typing
  // their email at Plex. An admin's account also needs to be the Plex server's owner.
  function signInWithPlex(who, defaultSites) {
    if (!who.id) return { error: "Plex didn't say who you are.", code: "plex_failed" };
    const known = db.users.find((u) => u.plex === who.id);
    if (isBlocked(known || { email: "", plex: who.id })) return { error: "blocked", code: "blocked" };
    if (known) return { user: known };
    const email = norm(who.email);
    if (!email || !who.confirmed) return { error: "This Plex account has no confirmed email.", code: "plex_unconfirmed" };
    const block = db.blocked.find((b) => b.email === email);
    if (block) {
      if (!block.plex) { block.plex = who.id; save(); } // still blocked if they change their email at Plex
      return { error: "blocked", code: "blocked" };
    }
    let user = byEmail(email);
    if ((user?.admin || email === owner) && !who.owner) return { error: "This is the admin's email, but not the Plex server's owner.", code: "plex_admin" };
    if (user?.plex) return { error: "That Frunk account uses another Plex account.", code: "plex_other" };
    if (!user) {
      // Nobody picked this person, so the default page's tiles come without grants: being
      // on the Plex server doesn't open the other apps (Frunk Access) by itself.
      const invited = !!pendingInvite(email);
      user = newUser({ email, name: who.name, sites: invited ? startingTiles(email, defaultSites) : defaultSites });
    }
    user.plex = who.id;
    save();
    return { user };
  }

  async function signInWithPassword(email, password) {
    const user = byEmail(email);
    password = String(password || "").slice(0, 1024);
    // Always run scrypt so response time doesn't reveal which emails exist.
    const ok = await checkPassword(password, user?.password || DUMMY_HASH);
    if (!ok || !user?.password || isBlocked(user)) return null;
    const { params } = parseHash(user.password);
    if (params.N !== SCRYPT.N || params.r !== SCRYPT.r || params.p !== SCRYPT.p) {
      user.password = await hashPassword(password); // upgrade an older, weaker hash
      save();
    }
    return user;
  }

  // Create an account (or reset a password) from an invite link.
  async function acceptInvite(token, { name, password, avatarColor }, defaultSites) {
    const invite = findInvite(token);
    if (!invite || isBlocked({ email: invite.email })) return { error: "This invite link has expired or was already used." };
    password = String(password || "");
    if (password.length < 8) return { error: "Use at least 8 characters for your password." };
    if (password.length > 1024) return { error: "That password is too long." };
    const hash = await hashPassword(password);
    if (!findInvite(token)) return { error: "This invite link has expired or was already used." };
    let user = byEmail(invite.email);
    if (user) endUserSessions(user.id); // a password reset signs out everywhere else
    else {
      user = newUser({ email: invite.email, name, sites: startingTiles(invite.email, defaultSites) });
      setAvatarColor(user, /^#[0-9a-f]{6}$/i.test(String(avatarColor)) ? avatarColor : null); // chosen on the sign-up form
    }
    user.password = hash;
    db.invites = db.invites.filter((i) => i.email !== invite.email); // used up
    save();
    return { user };
  }

  // ---------- Sessions ----------
  // info: { device: { kind, name, os, browser } (device-info.js), ip, how }, for "where
  // you're signed in".
  function createSession(userId, info = {}) {
    const token = crypto.randomBytes(32).toString("base64url");
    db.sessions[sha(token)] = { ...info, userId, expires: Date.now() + SESSION_DAYS * 86_400_000, created: Date.now(), seen: Date.now() };
    for (const [k, s] of Object.entries(db.sessions)) if (s.expires < Date.now()) delete db.sessions[k];
    save();
    return token;
  }
  // ip, device(): when and from where it was last used (at most hourly), and what device
  // it is for a sign-in from before devices were noted.
  function userForSession(token, ip, device) {
    if (!token) return null;
    const s = db.sessions[sha(token)];
    if (!s || s.expires < Date.now()) return null;
    let touched = false;
    if (!s.device && device) { s.device = device(); touched = true; }
    if (Date.now() - (s.seen || 0) > 3600_000 || (ip && s.ip !== ip)) { s.seen = Date.now(); if (ip) s.ip = ip; touched = true; }
    if (touched) save();
    const user = byId(s.userId);
    return user && !isBlocked(user) ? user : null;
  }
  // Where they're signed in, most recently used first; id: a short piece of the hash.
  const sessionsOf = (userId, currentToken) => Object.entries(db.sessions).filter(([, s]) => s.userId === userId && s.expires >= Date.now())
    .map(([hash, s]) => ({
      id: hash.slice(0, 16), device: s.device || null, how: s.how || null, ip: s.ip || null,
      created: s.created || null, seen: s.seen || null, current: !!currentToken && hash === sha(currentToken),
    }))
    .sort((a, b) => b.current - a.current || (b.seen || 0) - (a.seen || 0));
  function endSessionById(userId, id) {
    const hit = Object.entries(db.sessions).find(([hash, s]) => s.userId === userId && hash.slice(0, 16) === id);
    if (!hit) return false;
    delete db.sessions[hit[0]];
    save();
    return true;
  }
  function endOtherSessions(userId, currentToken) {
    const keep = currentToken ? sha(currentToken) : null;
    for (const [k, s] of Object.entries(db.sessions)) if (s.userId === userId && k !== keep) delete db.sessions[k];
    save();
  }
  // Their own password, for accounts that sign in with an email and password (made from
  // an invite link). The current one first; every other device they're signed in on is
  // signed out (keep: this session's token). Google accounts have no password to change.
  async function changePassword(user, { current, password }, keep) {
    password = String(password || "");
    if (password.length < 8) return { error: "Use at least 8 characters for your password." };
    if (password.length > 1024) return { error: "That password is too long." };
    if (!user.password) return { error: "This account signs in with Google." };
    if (!(await checkPassword(String(current || "").slice(0, 1024), user.password))) {
      return { error: "That isn't your current password.", wrong: true };
    }
    user.password = await hashPassword(password);
    const kept = keep ? sha(keep) : null;
    for (const [k, s] of Object.entries(db.sessions)) if (s.userId === user.id && k !== kept) delete db.sessions[k];
    save();
    return { ok: true };
  }
  function endUserSessions(userId) {
    for (const [k, s] of Object.entries(db.sessions)) if (s.userId === userId) delete db.sessions[k];
  }
  function endSession(token) {
    if (token && db.sessions[sha(token)]) {
      delete db.sessions[sha(token)];
      save();
    }
  }

  // ---------- Admin ----------
  function people() {
    return {
      users: db.users.map((u) => ({
        id: u.id, email: u.email, name: u.name, admin: !!u.admin,
        google: !!u.google, plex: !!u.plex, password: !!u.password, blocked: isBlocked(u), tiles: u.sites.length, created: u.created,
      })),
      invites: db.invites.map((i) => ({
        id: i.hash.slice(0, 16), email: i.email, created: i.created, existing: !!byEmail(i.email),
        expires: new Date(Date.parse(i.created) + INVITE_DAYS * 86_400_000).toISOString(),
        expired: expired(i),
        tiles: (i.tiles || []).map((t) => t.name),
      })),
      blocked: db.blocked.filter((b) => !byEmail(b.email)).map((b) => b.email), // without an account here
    };
  }
  function deleteUser(id) {
    const user = byId(id);
    if (!user || user.email === owner) return false;
    db.users = db.users.filter((u) => u.id !== id);
    endUserSessions(id);
    save();
    return true;
  }

  function setName(user, name) {
    name = String(name || "").trim().slice(0, 60);
    if (!name) return false;
    user.name = name;
    save();
    return true;
  }

  // Color of this person's profile circle; null = the default.
  function setAvatarColor(user, color) {
    if (color !== null && !/^#[0-9a-f]{6}$/i.test(String(color))) return false;
    if (color) user.avatarColor = color.toLowerCase();
    else delete user.avatarColor;
    delete user.pickColor;
    save();
    return true;
  }

  function setSites(user, sites) {
    user.sites = keepGrants(user.sites || [], sites);
    save();
  }

  // A tile an admin sent this person: the tile at the end of their page, and
  // { tile, name, from, at } kept until they've seen the notice (ackSharedTiles).
  function addSharedTile(user, site, entry) {
    user.sites = [...user.sites, site];
    user.sharedTiles = [...(user.sharedTiles || []), entry];
    save();
  }
  function ackSharedTiles(user) {
    if (!user.sharedTiles) return;
    delete user.sharedTiles;
    save();
  }

  // A connected app (Watch Party): { token, account }, or null to disconnect.
  function setApp(user, id, conn) {
    user.apps ||= {};
    if (conn) user.apps[id] = { token: conn.token, account: conn.account };
    else delete user.apps[id];
    save();
  }

  const allUsers = () => db.users;

  return {
    load, flush, ensureOwner, signInWithGoogle, signInWithPlex, signInWithPassword, acceptInvite, findInvite, pendingInvite, byEmail,
    createInvite, renewInvite, deleteInvite, createSession, userForSession, endSession,
    people, deleteUser, setBlocked, isBlocked, setSites, setName, changePassword, sessionsOf, endSessionById, endOtherSessions, setAvatarColor, setApp, allUsers, addSharedTile, ackSharedTiles, grantTile, grantStamp,
  };
}

module.exports = { createAccounts, SESSION_DAYS };

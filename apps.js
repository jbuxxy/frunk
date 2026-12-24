// Apps a Watch Party can play from: servers the admin names in the
// environment (ABS_URL, PLEX_URL). Each person connects their own account;
// requests only ever go to the configured server, so nobody can point Frunk
// at another machine. Keys and tokens stay on the server.
const crypto = require("node:crypto");

// A stream from an app, played through Frunk. Members ask for short aliases
// ("0.m3u8", "17.ts"), never the app's own addresses, and Frunk adds the
// host's credentials. Playlists are rewritten so every entry is an alias too.
// The entry playlist is fetched from the app once and reused: for Plex, asking
// again restarts the conversion, so each new member would set everyone back.
const PIECE_WAIT_MS = 10_000;
function createStream({ entry, headers, stop = () => {} }) {
  const urls = [];
  const ids = new Map();
  function alias(url) {
    let n = ids.get(url);
    if (n === undefined) {
      n = urls.push(url) - 1;
      ids.set(url, n);
    }
    const ext = /\.(m3u8|ts|m4s|mp4|aac|mp3|vtt)$/.exec(new URL(url).pathname);
    return `${n}.${ext ? ext[1] : "bin"}`;
  }
  const urlOf = (name) => {
    const url = urls[Number(/^(\d+)\./.exec(name)?.[1])];
    return url && alias(url) === name ? url : null;
  };
  const entryName = alias(entry);
  let entryCopy = null; // { text, type, url } once the app answered
  return {
    entry: entryName,
    stop,
    // The upstream response for an alias, or null for one this stream never gave out.
    async fetch(name, range) {
      const url = urlOf(name);
      if (!url) return null;
      if (name === entryName && entryCopy) return copyResponse(entryCopy);
      const get = () => fetch(url, { headers: { ...headers, ...(range ? { range } : {}) }, signal: AbortSignal.timeout(60_000) });
      let r = await get();
      // Apps convert as they go: right after a start or a long skip, a piece
      // is "not found" for a few seconds. Wait for it here, so every player
      // (each with its own retry rules) just sees it arrive a little late.
      const waitUntil = Date.now() + PIECE_WAIT_MS;
      while (r.status === 404 && !/\.m3u8$/.test(name) && Date.now() < waitUntil) {
        await r.arrayBuffer().catch(() => {});
        await new Promise((res) => setTimeout(res, 700));
        r = await get();
      }
      if (name !== entryName || !r.ok) return r;
      entryCopy = { text: await r.text(), type: r.headers.get("content-type"), url: r.url };
      return copyResponse(entryCopy);
    },
    rewrite(text, base) {
      return text.split("\n").map((line) => {
        const l = line.trim();
        if (!l) return line;
        if (l.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${alias(new URL(u, base).href)}"`);
        return alias(new URL(l, base).href);
      }).join("\n");
    },
  };
}

// A Response for a kept playlist; url is where it came from, for its relative entries.
function copyResponse({ text, type, url }) {
  const r = new Response(text, { headers: { "content-type": type || "application/vnd.apple.mpegurl" } });
  Object.defineProperty(r, "url", { value: url });
  return r;
}

// Audiobookshelf, connected with an API key. Books play through its HLS
// transcoder, so a book of many files is one stream.
function createAbs(baseUrl) {
  const base = baseUrl.replace(/\/$/, "");
  async function call(token, path, { method = "GET", body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error("Audiobookshelf didn't accept that key."), { status: 401 });
    if (!res.ok) throw new Error(`Audiobookshelf answered ${res.status}.`);
    return res.json();
  }
  const author = (m) => m.authorName || (m.authors || []).map((a) => a.name).join(", ");
  const toItem = (li) => ({ id: li.id, title: li.media.metadata.title || "Untitled", subtitle: author(li.media.metadata), kind: "audio", art: true, shape: "square" });
  async function bookLibraries(token) {
    const { libraries } = await call(token, "/api/libraries");
    return libraries.filter((l) => l.mediaType === "book");
  }

  return {
    id: "abs",
    name: "Audiobookshelf",
    connect: "key",
    help: "In Audiobookshelf, open Settings → API Keys, add a key, and paste it here.",
    hosts: [new URL(base).hostname],
    dash: "audiobookshelf", // its logo, for the picker's tab
    // { token, account } for a key that works; throws otherwise.
    async connectKey(token) {
      const me = await call(token, "/api/me");
      return { token, account: me.username || "your account" };
    },
    // Recently added, or what matches q, across the book libraries.
    async browse(token, q) {
      const items = [];
      for (const lib of await bookLibraries(token)) {
        if (q) {
          const found = await call(token, `/api/libraries/${lib.id}/search?${new URLSearchParams({ q, limit: "12" })}`);
          items.push(...(found.book || []).map((b) => toItem(b.libraryItem)));
        } else {
          const { results } = await call(token, `/api/libraries/${lib.id}/items?${new URLSearchParams({ sort: "addedAt", desc: "1", limit: "24", minified: "1" })}`);
          items.push(...results.map(toItem));
        }
      }
      return items.slice(0, 48);
    },
    // A playback session on the host's account, ended by stream.stop().
    async start(token, itemId) {
      const s = await call(token, `/api/items/${encodeURIComponent(itemId)}/play`, {
        method: "POST",
        body: { deviceInfo: { clientName: "Frunk Watch Party" }, forceTranscode: true, forceDirectPlay: false, mediaPlayer: "html5", supportedMimeTypes: [] },
      });
      const track = (s.audioTracks || [])[0];
      if (!track || !/^\/hls\//.test(track.contentUrl)) throw new Error("Audiobookshelf didn't start a stream.");
      return {
        title: s.displayTitle || "Untitled",
        subtitle: s.displayAuthor || "",
        kind: "audio",
        art: true,
        stream: createStream({
          entry: base + track.contentUrl,
          headers: { authorization: `Bearer ${token}` },
          stop: () => call(token, `/api/session/${encodeURIComponent(s.id)}/close`, { method: "POST", body: {} }).catch(() => {}),
        }),
      };
    },
    art: (token, itemId) => fetch(`${base}/api/items/${encodeURIComponent(itemId)}/cover?width=400`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) }),
  };
}

// Plex, connected by entering a code at plex.tv/link. What's stored is the
// token for this one server (not the whole Plex account), so it works for
// people the server is shared with too. Everyone in a party watches one
// transcode session: Plex works once, Frunk hands the pieces out.
function createPlex(baseUrl, plexTv = "https://plex.tv") {
  const base = baseUrl.replace(/\/$/, "");
  // Plex knows each app by an id; this one is fixed per Frunk server.
  const client = `frunk-${crypto.createHash("sha256").update(base).digest("hex").slice(0, 16)}`;
  const plexHeaders = (token) => ({
    accept: "application/json",
    "x-plex-client-identifier": client,
    "x-plex-product": "Frunk",
    "x-plex-platform": "Chrome",
    "x-plex-device-name": "Frunk Watch Party",
    ...(token ? { "x-plex-token": token } : {}),
  });
  async function call(url, token, { method = "GET" } = {}) {
    const res = await fetch(url, { method, headers: plexHeaders(token), signal: AbortSignal.timeout(15_000) });
    if (res.status === 401) throw Object.assign(new Error("Plex didn't accept this account. Connect it again."), { status: 401 });
    if (!res.ok) throw new Error(`Plex answered ${res.status}.`);
    return res.json();
  }
  const library = async (token, path) => (await call(base + path, token)).MediaContainer || {};

  // Folders (shows, seasons, artists, albums) open; the rest play.
  const FOLDERS = ["show", "season", "artist", "album"];
  // How the picker draws each: posters for movies, shows and seasons, a wide
  // still for episodes, square covers for music.
  const SHAPES = { movie: "poster", show: "poster", season: "poster", episode: "wide", artist: "square", album: "square", track: "square" };
  // wide: as a Continue watching card (a movie's backdrop, an episode's still).
  // inShow: an episode listed in its season ("Episode 3 · 42 min").
  function toItem(m, { wide = false, inShow = false } = {}) {
    const item = baseItem(m);
    item.shape = SHAPES[m.type] || "square";
    item.img = "thumb";
    const minutes = m.duration ? Math.round(m.duration / 60000) : 0;
    if (m.year) item.year = m.year;
    if (minutes) item.minutes = minutes;
    if (m.viewOffset && m.duration) item.progress = Math.round(Math.min(1, m.viewOffset / m.duration) * 1000) / 1000;
    if (m.librarySectionID != null) item.section = String(m.librarySectionID);
    if (m.type === "episode" && inShow) item.subtitle = [m.index != null && `Episode ${m.index}`, minutes && `${minutes} min`].filter(Boolean).join(" · ");
    if (wide) {
      if (m.type === "episode") {
        item.title = m.grandparentTitle || item.title;
        item.subtitle = [m.parentIndex != null && m.index != null && `S${m.parentIndex}E${m.index}`, m.title].filter(Boolean).join(" · ");
      } else if (m.art) {
        item.img = "art";
        item.art = true;
      }
      item.shape = "wide";
    }
    return item;
  }
  function baseItem(m) {
    const kind = FOLDERS.includes(m.type) ? "folder" : m.type === "track" ? "audio" : "video";
    const ep = m.type === "episode" && m.parentIndex != null ? ` · S${m.parentIndex}E${m.index}` : "";
    const subtitle = {
      movie: m.year ? String(m.year) : "",
      show: m.childCount ? `${m.childCount} season${m.childCount === 1 ? "" : "s"}` : m.year ? String(m.year) : "",
      season: m.parentTitle || "",
      episode: `${m.grandparentTitle || ""}${ep}`,
      artist: "Artist",
      album: m.parentTitle || "",
      track: m.grandparentTitle || m.originalTitle || "",
    }[m.type] || "";
    return { id: String(m.ratingKey), title: m.title || "Untitled", subtitle, kind, art: !!(m.thumb || m.parentThumb || m.grandparentThumb) };
  }
  const PLAYABLE = ["movie", "show", "season", "episode", "artist", "album", "track"];
  const VIDEO_TYPES = ["movie", "show", "season", "episode"];

  return {
    id: "plex",
    name: "Plex",
    connect: "link",
    linkAt: "plex.tv/link", // where the code is entered
    // Your Plex tile and the Plex web app.
    hosts: [new URL(base).hostname, "app.plex.tv"],
    dash: "plex",
    link: {
      async start() {
        const pin = await call(`${plexTv}/api/v2/pins`, null, { method: "POST" });
        return { id: pin.id, code: pin.code };
      },
      // Plex's own sign-in page, which comes back to returnTo (Sign in with Plex). It
      // needs a "strong" code: a long one nobody types.
      async startWeb(returnTo) {
        const pin = await call(`${plexTv}/api/v2/pins?strong=true`, null, { method: "POST" });
        const q = new URLSearchParams({ clientID: client, code: pin.code, forwardUrl: returnTo, "context[device][product]": "Frunk" });
        return { id: pin.id, url: `https://app.plex.tv/auth#?${q}` };
      },
      // { token, account, who } once the code was entered, null while waiting. who: the
      // Plex account itself, for signing in to Frunk (confirmed: Plex checked the email is
      // theirs; owner: this server is theirs, not shared with them).
      async check(pinId) {
        const pin = await call(`${plexTv}/api/v2/pins/${encodeURIComponent(pinId)}`, null);
        if (!pin.authToken) return null;
        const machine = (await library(null, "/identity")).machineIdentifier;
        const resources = await call(`${plexTv}/api/v2/resources?includeHttps=1`, pin.authToken);
        const server = resources.find((r) => r.clientIdentifier === machine);
        if (!server || !server.accessToken) throw new Error("That Plex account can't see this server. Ask the owner to share it with you.");
        const user = await call(`${plexTv}/api/v2/user`, pin.authToken);
        return {
          token: server.accessToken,
          account: user.username || user.title || "your account",
          who: { id: String(user.id || ""), email: user.email || "", confirmed: user.confirmed === true, name: user.friendlyName || user.title || user.username || "", owner: server.owned === true },
        };
      },
    },
    // Top level: what you were watching (group "Continue watching"), then each
    // movie, TV and music library (group "Libraries"). in: a folder to open
    // ("s<section>", or an item id). only: { video, sections } narrows the libraries
    // and search results to video, and to those library ids (FSP's view).
    async browse(token, q, folder, only = {}) {
      const types = only.video ? VIDEO_TYPES : PLAYABLE;
      const shown = (section) => !only.sections || only.sections.has(String(section));
      if (q) {
        const found = await library(token, `/hubs/search?${new URLSearchParams({ query: q, limit: "10" })}`);
        return (found.Hub || []).flatMap((h) => h.Metadata || [])
          .filter((m) => types.includes(m.type) && (m.librarySectionID == null || shown(m.librarySectionID)))
          .slice(0, 48).map((m) => toItem(m));
      }
      if (!folder) {
        const [{ Directory = [] }, deck] = await Promise.all([
          library(token, "/library/sections"),
          library(token, `/library/onDeck?${new URLSearchParams({ "X-Plex-Container-Start": "0", "X-Plex-Container-Size": "16" })}`).catch(() => ({})),
        ]);
        return [
          ...(deck.Metadata || []).map((m) => ({ ...toItem(m, { wide: true }), group: "Continue watching" })),
          ...Directory.filter((d) => (only.video ? ["movie", "show"] : ["movie", "show", "artist"]).includes(d.type) && shown(d.key)).map((d) => ({
            id: `s${d.key}`, title: d.title, subtitle: { movie: "Movies", show: "TV shows", artist: "Music" }[d.type],
            kind: "folder", art: false, shape: "library", library: d.type, group: "Libraries",
          })),
        ];
      }
      const section = /^s(\d+)$/.exec(folder);
      const path = section
        ? `/library/sections/${section[1]}/all?${new URLSearchParams({ sort: "addedAt:desc", "X-Plex-Container-Start": "0", "X-Plex-Container-Size": "90" })}`
        : `/library/metadata/${encodeURIComponent(folder)}/children`;
      return ((await library(token, path)).Metadata || []).map((m) => toItem(m, { inShow: !section }));
    },
    async start(token, itemId) {
      const [m] = (await library(token, `/library/metadata/${encodeURIComponent(itemId)}`)).Metadata || [];
      if (!m || FOLDERS.includes(m.type)) throw new Error("That can't be played.");
      const item = baseItem(m);
      const session = crypto.randomUUID();
      const audio = item.kind === "audio";
      // HLS for every player; video is copied when the car can already play it
      // (no work for Plex), otherwise made into 1080p H.264. Music is made AAC.
      const params = new URLSearchParams({
        path: `/library/metadata/${m.ratingKey}`, mediaIndex: "0", partIndex: "0", protocol: "hls", fastSeek: "1", location: "lan",
        directPlay: "0", directStream: audio ? "0" : "1", directStreamAudio: audio ? "0" : "1",
        session, "X-Plex-Session-Identifier": session, "X-Plex-Client-Identifier": client, "X-Plex-Product": "Frunk", "X-Plex-Platform": "Chrome",
        ...(audio ? { musicBitrate: "320" } : { videoQuality: "100", maxVideoBitrate: "8000", videoResolution: "1920x1080", subtitles: "auto" }),
      });
      const kind = audio ? "music" : "video";
      const universal = `${base}/${kind}/:/transcode/universal`;
      // Plex's own players ask for a decision first; without it Plex refuses
      // every other start. It also says when something can't be played at all.
      const decision = (await call(`${universal}/decision?${params}`, token)).MediaContainer || {};
      if (decision.generalDecisionCode >= 2000) throw new Error(`Plex can't play that: ${decision.generalDecisionText || "no way to convert it"}.`);
      const keepAlive = setInterval(() => fetch(`${universal}/ping?session=${session}`, { headers: plexHeaders(token) }).catch(() => {}), 30_000);
      keepAlive.unref();
      return {
        title: m.type === "episode" ? m.grandparentTitle || item.title : item.title,
        subtitle: m.type === "episode" ? `${item.subtitle.slice((m.grandparentTitle || "").length + 3)} · ${m.title}` : item.subtitle, // "S1E3 · Pilot"
        kind: item.kind,
        art: item.art,
        stream: createStream({
          entry: `${universal}/start.m3u8?${params}`,
          headers: plexHeaders(token),
          stop: () => {
            clearInterval(keepAlive);
            fetch(`${universal}/stop?session=${session}`, { headers: plexHeaders(token) }).catch(() => {});
          },
        }),
      };
    },
    // shape: the size the picker draws it at; img: "thumb" (poster, still, cover)
    // or "art" (a movie's backdrop).
    art(token, itemId, { shape = "square", img = "thumb" } = {}) {
      if (!/^\d+$/.test(itemId)) return false;
      const [width, height] = ART_SIZES[shape] || ART_SIZES.square;
      return fetch(`${base}/photo/:/transcode?${new URLSearchParams({ width, height, minSize: "1", upscale: "1", url: `/library/metadata/${itemId}/${img === "art" ? "art" : "thumb"}` })}`, { headers: plexHeaders(token), signal: AbortSignal.timeout(15_000) });
    },
  };
}
const ART_SIZES = { poster: [300, 450], wide: [480, 270], square: [400, 400] };

// FSP's partner API (server to server, LAN only, a shared secret): the car player's
// streams, the libraries FSP shows, the copy it plays, a party car's notes. Always
// asked with the party host's own Plex key.
function createPartner(url, secret) {
  const base = url.replace(/\/$/, "");
  return {
    base,
    call: (path, token, { method = "GET", body, signal = AbortSignal.timeout(15_000) } = {}) => fetch(base + path, {
      method,
      signal,
      body: body && JSON.stringify(body),
      headers: { authorization: `Bearer ${secret}`, "x-plex-token": token || "", ...(body ? { "content-type": "application/json" } : {}) },
    }),
  };
}

// FSP (Front Seat Plex, the car player for Plex): the same Plex server, browsed the
// way FSP shows it, so without a library that only holds bigger copies (a 4K
// library whose titles are all in a smaller one too), and video only. It plays as
// Plex does, from the copy FSP would play, with the host's Plex connection.
function createFsp(plex, partner, publicUrl) {
  const shownCache = new Map(); // token -> { ids: Set of section ids, at }
  // The libraries FSP shows; null when FSP can't be asked (then every video one shows).
  async function shown(token) {
    const hit = shownCache.get(token);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.ids;
    try {
      const r = await partner.call("/partner/sections", token, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return null;
      const ids = new Set(((await r.json()).ids || []).map(String));
      shownCache.set(token, { ids, at: Date.now() });
      return ids;
    } catch {
      return null;
    }
  }
  return {
    id: "fsp",
    name: "FSP",
    via: "plex", // uses the Plex connection
    car: true,
    hosts: hostnames(publicUrl),
    icon: `${partner.base}/icon.svg`, // its logo, for the picker's tab
    async browse(token, q, folder) {
      return plex.browse(token, q, folder, { video: true, sections: folder && !q ? null : await shown(token) });
    },
    // FSP's choice of copy (a 4K title's 1080p twin), so phones in the party don't make
    // Plex transcode 4K either.
    async start(token, itemId) {
      let id = itemId;
      try {
        const r = await partner.call(`/partner/twin?${new URLSearchParams({ id: itemId })}`, token, { signal: AbortSignal.timeout(10_000) });
        if (r.ok) id = String((await r.json()).id || itemId);
      } catch {}
      return plex.start(token, id);
    },
    art: (token, itemId, opts) => plex.art(token, itemId, opts),
  };
}

// "https://a.example/x" -> ["a.example"]; nothing for an unset or bad address.
function hostnames(url) {
  try {
    return url ? [new URL(url).hostname.replace(/^www\./, "")] : [];
  } catch {
    return [];
  }
}

function createApps(env) {
  const partner = env.FSP_URL && env.FSP_SECRET ? createPartner(env.FSP_URL, env.FSP_SECRET) : null;
  const plex = env.PLEX_URL && createPlex(env.PLEX_URL, env.PLEX_TV_URL);
  if (plex && partner) plex.car = true; // car: plays in the car through FSP
  const list = [
    plex,
    plex && partner && createFsp(plex, partner, env.FSP_PUBLIC_URL),
    env.ABS_URL && createAbs(env.ABS_URL),
  ].filter(Boolean);
  const byId = (id) => list.find((a) => a.id === id) || null;
  return {
    list,
    byId,
    partner,
    // What people connect (FSP isn't one: it uses the Plex connection).
    connections: list.filter((a) => !a.via),
    connectionOf: (id) => byId(id)?.via || id,
  };
}

module.exports = { createApps, createStream };

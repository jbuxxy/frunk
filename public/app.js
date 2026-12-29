// Frunk — launcher UI
(() => {
  const $ = (id) => document.getElementById(id);
  const grid = $("grid");
  const siteDialog = $("siteDialog");
  const siteForm = $("siteForm");
  // This deploy's asset version, from our own script URL (app.js?v=...).
  const ASSET_V = new URL(document.currentScript.src).searchParams.get("v") || "";

  const PALETTE = ["#3e6ae1", "#e82127", "#1db954", "#e5a00d", "#9146ff", "#00a3a3", "#ff6b35", "#d63384"];
  // The Tesla browser doesn't name itself: it reports plain Linux Chrome
  // ("X11; Linux x86_64 ... Chrome/148"). What sets it apart is the
  // touchscreen, which Linux desktops almost never have. ChromeOS ("CrOS") and
  // Android identify themselves differently, so they're excluded.
  const isTesla = (() => {
    const ua = navigator.userAgent;
    if (/\bTesla\b/i.test(ua)) return true;
    return /X11; Linux/.test(ua) && !/Android|CrOS/.test(ua) && navigator.maxTouchPoints > 0;
  })();
  const params = new URLSearchParams(location.search);

  let sites = [];
  let shared = []; // tiles an admin sent you that you haven't acknowledged: { tile, name, from }
  let editing = false;
  let editingId = null;

  const store = {
    sget(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    sset(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
    sdel(k) { try { sessionStorage.removeItem(k); } catch {} },
    lget(k) { try { return localStorage.getItem(k); } catch { return null; } },
    lset(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };

  // ---------- Fullscreen via the YouTube redirect ----------
  // The Tesla browser goes fullscreen on youtube.com and stays fullscreen after
  // leaving, so a pass through youtube.com/redirect (one "Go to site" tap)
  // turns fullscreen on for the rest of the session.
  // openId: a tile to open once back from YouTube, so the tap isn't wasted.
  function fullscreenUrl(openId) {
    const back = `${location.origin}/?fs=1${openId ? `&open=${encodeURIComponent(openId)}` : ""}`;
    return `https://www.youtube.com/redirect?q=${encodeURIComponent(back)}`;
  }

  const openAfterFullscreen = params.get("open");
  if (params.get("fs") === "1") {
    store.sset("frunk-fs", "1");
    history.replaceState(null, "", "/" + (location.hash || ""));
  }
  const inFullscreen = store.sget("frunk-fs") === "1";
  // Only the car can use the YouTube fullscreen trick, so only nudge there.
  const wantsFullscreen = isTesla && !inFullscreen;
  $("fsBtn").hidden = !wantsFullscreen;
  $("fsBtn").onclick = () => location.assign(fullscreenUrl());
  let fsPromptShown = false; // once per fresh load

  // ---------- Clock ----------
  const clockFmt = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
  const tick = () => ($("clock").textContent = clockFmt.format(new Date()));
  tick();
  setInterval(tick, 10_000);

  // ---------- Helpers ----------
  // Buttons marked data-close (Cancel, Close, ×) just close their dialog.
  document.addEventListener("click", (e) => e.target.closest("[data-close]")?.closest("dialog")?.close());

  // Pair codes: 6 letters/digits, shown as "ABC DEF".
  const cleanCode = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fmtCode = (code) => `${code.slice(0, 3)} ${code.slice(3)}`;
  // Title Case for everything a person reads. Toasts, pop-ups and errors (the server's
  // too) all pass through here, so nothing slips by. Small words stay small unless they
  // start or end a sentence, or follow a colon or "·"; words that already have capitals
  // are kept, and so are addresses. ("Sign in" is a verb: Sign In.)
  const SMALL_WORDS = new Set("a an and as at but by for in nor of on or per the to via vs".split(" "));
  const CAPS = { pc: "PC", tv: "TV", ok: "OK", id: "ID", url: "URL", qr: "QR", api: "API", fsp: "FSP", gog: "GOG", wifi: "Wi-Fi" };
  function titleCase(text) {
    let start = true, before = "";
    return String(text).split(/(\s+)/).map((word, i, all) => {
      if (!word.trim()) return word;
      const [, lead, core, tail] = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(word);
      const first = start || /·/.test(lead) || /[.!?]/.test(tail) || i === all.length - 1;
      start = core ? /[:.!?]/.test(tail) || /·/.test(tail) : start || /[·:]/.test(word);
      const verb = /^sign(s|ed|ing)?$/i.test(before) && core === "in";
      before = tail ? "" : core;
      if (!core || /[@/]|\w\.\w/.test(core) || core !== core.toLowerCase()) return word;
      if (CAPS[core]) return lead + CAPS[core] + tail;
      if (!first && !verb && SMALL_WORDS.has(core)) return word;
      return lead + core.replace(/(^|-)(\p{L})/gu, (_, dash, c) => dash + c.toUpperCase()) + tail;
    }).join("");
  }

  function toast(msg, ms = 2600) {
    const t = $("toast");
    t.textContent = titleCase(msg);
    // Re-show so it stacks above a modal opened since the last toast.
    if (t.matches(":popover-open")) t.hidePopover();
    t.showPopover();
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.hidePopover(), ms);
  }

  // Runs a button's action with the button disabled, so a tap visibly registers
  // and can't fire twice. A failure toasts; if fn resolves truthy and there's a
  // done label, the button shows it briefly ("Copied ✓").
  async function pressed(b, fn, done) {
    const label = b.textContent;
    b.disabled = true;
    try {
      if ((await fn()) && done) {
        b.textContent = done;
        b.classList.add("done");
        setTimeout(() => {
          b.textContent = label;
          b.classList.remove("done");
        }, 1800);
      }
    } catch (err) {
      toast(err.message, 5000);
    } finally {
      b.disabled = false;
    }
  }

  function normalizeUrl(raw) {
    let s = raw.trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) s = "https://" + s;
    try { return new URL(s).href; } catch { return null; }
  }

  // Small stable string hash, for default colors and cache-busting versions.
  function hash(str) {
    let h = 0;
    for (const c of str) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h;
  }

  function colorFor(site) {
    return site.color || PALETTE[hash(site.url) % PALETTE.length];
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(titleCase(body.error || `HTTP ${res.status}`)), { status: res.status });
    }
    return body;
  }

  // ---------- Rendering ----------
  function luminance(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  // Card background + logo color.
  //  - single-color brand marks: white logo on the brand color, or for bright
  //    brands (Spotify green) a colored logo on a dark card
  //  - full-color logos/images: a deep tint of the logo's main color, filled in
  //    once the image is sampled (see tintFromImage)
  function cardColors(site) {
    if (site.color) return { bg: site.color, fg: luminance(site.color) > 0.6 ? "#111" : "#fff" };
    const art = site.art;
    // A see-through logo from the site itself (tileArt): its own color.
    if (!art && site.id && clearTints.has(iconSrc(site))) return clearTints.get(iconSrc(site));
    if (art && art.type === "mark") {
      const l = luminance(art.hex);
      if (l > 0.35) return { bg: "#17191d", fg: art.hex };
      if (l < 0.02) return { bg: "#22252b", fg: "#fff" };
      return { bg: art.hex, fg: "#fff" };
    }
    if (art && art.type === "image") return tintCache.get(art.src) || { bg: NEUTRAL, fg: "#fff" };
    return { bg: colorFor(site), fg: "#fff" };
  }

  // ---------- Auto color from a logo image ----------
  const NEUTRAL = "#1f2228";
  const LIGHT = "#e9ebef"; // for dark/black logos that would vanish on a dark card
  const tintCache = new Map(); // image src -> { bg, fg }
  const clearTints = new Map(); // a site icon's src -> { bg, fg }, once seen to be see-through

  // Main hue of a logo -> deep tinted card color. Multicolor logos (Immich's
  // pinwheel) and white/gray ones get the neutral dark card; mostly black logos
  // (Frigate) get a light card so they stay visible.
  function tintFromImage(img) {
    const dark = { bg: NEUTRAL, fg: "#fff" };
    try {
      const n = 40;
      const c = document.createElement("canvas");
      c.width = c.height = n;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, n, n);
      const px = ctx.getImageData(0, 0, n, n).data;
      const buckets = new Array(24).fill(0);
      const satSum = new Array(24).fill(0);
      let opaque = 0, colorful = 0, lumSum = 0, light = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 160) continue;
        opaque++;
        const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumSum += lum;
        if (lum > 0.7) light++;
        const sat = max === 0 ? 0 : d / max;
        if (sat < 0.25 || max < 0.2) continue;
        let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        h = (h * 60 + 360) % 360;
        const k = Math.floor(h / 15);
        buckets[k]++;
        satSum[k] += sat;
        colorful++;
      }
      if (!opaque) return dark;
      // Light card only for logos with no light parts at all (a black bird, not
      // a dark badge with white lettering like Disney+).
      if (colorful / opaque < 0.12) return lumSum / opaque < 0.3 && light / opaque < 0.01 ? { bg: LIGHT, fg: "#111" } : dark;
      // Merge neighbouring buckets so one hue split across a boundary still wins.
      let best = 0, bestCount = -1;
      for (let k = 0; k < 24; k++) {
        const cnt = buckets[k] + buckets[(k + 1) % 24];
        if (cnt > bestCount) { bestCount = cnt; best = k; }
      }
      if (bestCount / colorful < 0.55) return dark; // multicolor
      const total = buckets[best] + buckets[(best + 1) % 24];
      const hue = (best + (buckets[(best + 1) % 24] / Math.max(total, 1))) * 15;
      const sat = Math.min(0.7, (satSum[best] + satSum[(best + 1) % 24]) / total);
      // Yellow and amber darken to olive, which reads as green: a deep amber-brown instead.
      if (hue >= 30 && hue <= 65) return { bg: `hsl(30 ${Math.round(sat * 100)}% 19%)`, fg: "#fff" };
      return { bg: `hsl(${Math.round(hue)} ${Math.round(sat * 100)}% 17%)`, fg: "#fff" };
    } catch {
      return dark;
    }
  }

  function iconSrc(site) {
    // Versioned so a changed address, or a newly fetched icon (iconV), loads afresh.
    return `/api/icon/${site.id}?v=${hash(site.icon || site.url).toString(36)}${site.iconV || ""}`;
  }

  // A single-color brand logo, tinted with color via a CSS mask.
  function markEl(slug, color, className = "mini-mark") {
    const mark = document.createElement("div");
    mark.className = className;
    mark.style.background = color;
    mark.style.webkitMaskImage = mark.style.maskImage = `url(/api/logo/${slug})`;
    return mark;
  }

  // The card tint sampled from a loaded logo, worked out once per image.
  function tintOf(img, src) {
    if (!tintCache.has(src)) tintCache.set(src, tintFromImage(img));
    return tintCache.get(src);
  }

  // Card background + text color for a site; returns the logo color to use.
  function paintCard(el, site) {
    const { bg, fg } = cardColors(site);
    el.style.setProperty("--card", bg);
    el.style.color = fg === "#111" ? "#111" : "#fff";
    return fg;
  }

  // tile: the card element to tint once a full-color logo loads (if no custom color).
  function tileArt(site, fg, tile) {
    const art = site.art;
    // Single-color brand mark, tinted via CSS mask.
    if (art && art.type === "mark") return markEl(art.slug, fg, "mark");
    // Full-color logo or custom image, straight on the card.
    if (art && art.type === "image") {
      const logo = new Image();
      logo.alt = "";
      logo.className = "custom-logo";
      logo.onload = () => {
        const t = tintOf(logo, art.src);
        if (tile && !site.color) {
          tile.style.setProperty("--card", t.bg);
          tile.style.color = t.fg;
        }
      };
      logo.src = art.src;
      return logo;
    }
    // Site's own small icon as an app-style badge, letter until it loads. An
    // unsaved tile has no id yet, so the server has no icon for it: letter only.
    const badge = document.createElement("div");
    badge.className = "app-icon";
    badge.textContent = (site.name || "?").trim().charAt(0).toUpperCase();
    if (!site.id) return badge;
    const img = new Image();
    img.alt = "";
    img.src = iconSrc(site);
    img.onload = () => {
      // A logo on a transparent background (an SVG mark, a cut-out PNG) goes straight on
      // the card, which takes its color like the logos above; a square app icon, with
      // its own background, stays a badge.
      if (clearCorners(img)) {
        img.className = "custom-logo";
        const card = tile || badge.closest(".tile"); // the edit box's preview passes no tile
        badge.replaceWith(img);
        const src = iconSrc(site);
        const known = clearTints.has(src);
        clearTints.set(src, tintOf(img, src));
        if (card && !site.color) {
          card.style.setProperty("--card", clearTints.get(src).bg);
          card.style.color = clearTints.get(src).fg;
        }
        // The edit box: its Auto color swatch shows this color too, from now on.
        if (!known && !tile && siteDialog.open) refreshDraft();
        return;
      }
      badge.textContent = "";
      badge.classList.add("loaded");
      badge.append(img);
    };
    return badge;
  }

  // Whether an image's four corners are see-through.
  function clearCorners(img) {
    try {
      const n = 32;
      const c = document.createElement("canvas");
      c.width = c.height = n;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, n, n);
      return [[0, 0], [n - 1, 0], [0, n - 1], [n - 1, n - 1]].every(([x, y]) => ctx.getImageData(x, y, 1, 1).data[3] < 24);
    } catch {
      return false;
    }
  }

  function render() {
    document.body.classList.toggle("editing", editing);
    $("editBanner").hidden = !editing;
    $("editBtn").classList.toggle("on", editing);
    grid.replaceChildren();

    for (const site of sites) {
      const tile = document.createElement("button");
      tile.className = "tile";
      tile.dataset.id = site.id;
      tile.append(tileArt(site, paintCard(tile, site), tile));
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = site.name;
      tile.append(name);
      // Sent by an admin and not acknowledged yet.
      if (shared.some((s) => s.tile === site.id)) {
        tile.classList.add("is-new");
        tile.append(Object.assign(document.createElement("span"), { className: "new-badge", textContent: "New" }));
      }
      // In a Watch Party: apps that can play in it get a badge, the rest dim.
      const partyState = frunk.party && frunk.party.tileState(site);
      if (partyState === "locked") tile.classList.add("locked");
      if (partyState === "party") {
        tile.classList.add("party-app");
        tile.insertAdjacentHTML("beforeend", '<span class="party-badge" aria-label="Plays in the Party"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></span>');
      }
      grid.append(tile);
    }

    if (editing) {
      const add = document.createElement("button");
      add.className = "tile add";
      add.innerHTML = '<div class="plus">+</div><span class="name">Add site</span>';
      add.onclick = () => openSiteDialog(null);
      grid.append(add);
    }
  }

  // ---------- Launching ----------
  // Sites open as normal pages; the browser's back button (which works in
  // fullscreen) returns to Frunk.
  // Whether a tile asks to go fullscreen first (in the car): its own setting, else yes
  // for video services that play fullscreen, and no for the rest (FSP and the like play
  // in the page, and fullscreen turns the car's microphone off).
  const VIDEO_HOSTS = ["youtube.com", "netflix.com", "disneyplus.com", "primevideo.com", "amazon.com", "max.com", "hbomax.com",
    "hulu.com", "twitch.tv", "peacocktv.com", "paramountplus.com", "tv.apple.com", "tubitv.com", "pluto.tv", "crunchyroll.com", "sling.com"];
  function fullscreenByDefault(url) {
    const host = hostOf(url);
    return VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  }
  const asksFullscreen = (site) => (typeof site.fullscreen === "boolean" ? site.fullscreen : fullscreenByDefault(site.url));
  // A Plex tile in the car (when Frunk knows an FSP): offer FSP, whose player keeps going
  // while driving. A remembered choice ("fsp" or "plex", this car only) skips the question.
  const isPlexTile = (site) => isTesla && me.fsp && me.fsp.plexHosts.includes(hostOf(site.url));
  // Opens a site. FSP, opened while fullscreen, is told so (?fs=1, as from the YouTube
  // trick): the car doesn't say, and FSP otherwise offers to go fullscreen.
  function go(url) {
    if (inFullscreen && me.fsp && hostOf(url) === hostOf(me.fsp.url)) {
      try {
        const u = new URL(url);
        u.searchParams.set("fs", "1");
        url = u.href;
      } catch {}
    }
    location.assign(url);
  }
  function launch(site, { plexAsked = false } = {}) {
    if (!plexAsked && isPlexTile(site)) {
      const kept = store.lget("frunk-plex-choice");
      if (kept === "fsp") return go(me.fsp.url);
      if (kept !== "plex") return openPlexPrompt(site);
    }
    // Asked only while parked: out of Park there's nothing to go fullscreen for.
    if (wantsFullscreen && !fsPromptShown && asksFullscreen(site)) return parked().then((p) => (p ? openFullscreenPrompt(site) : go(site.url)));
    go(site.url);
  }

  // Parked? The car blocks every <video> once it's out of Park, so a silent one, drawn
  // from a canvas, either moves on (parked) or doesn't, however it's blocked (refused,
  // paused, or left hanging). Can't tell (not a car, no canvas stream): taken as parked,
  // so the question is asked as before.
  function parked() {
    if (!isTesla) return Promise.resolve(true);
    return new Promise((resolve) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      const ctx = canvas.getContext("2d");
      let n = 0;
      const draw = setInterval(() => {
        ctx.fillStyle = n++ % 2 ? "#000" : "#111";
        ctx.fillRect(0, 0, 2, 2);
      }, 50);
      const video = document.createElement("video");
      let done = false;
      const finish = (yes) => {
        if (done) return;
        done = true;
        clearInterval(draw);
        video.pause();
        video.srcObject = null;
        resolve(yes);
      };
      try {
        video.muted = true;
        video.playsInline = true;
        video.srcObject = canvas.captureStream(20);
      } catch {
        return finish(true);
      }
      video.play().catch(() => finish(false));
      setTimeout(() => finish(!video.paused && video.currentTime > 0), 800);
    });
  }

  const plexPrompt = $("plexPrompt");
  let plexSite = null;
  function openPlexPrompt(site) {
    plexSite = site;
    $("plexPromptRemember").checked = false;
    plexPrompt.showModal();
  }
  function plexChoice(choice) {
    if ($("plexPromptRemember").checked) store.lset("frunk-plex-choice", choice);
    plexPrompt.close();
    if (choice === "fsp") go(me.fsp.url);
    else launch(plexSite, { plexAsked: true });
  }
  $("plexPromptFsp").onclick = () => plexChoice("fsp");
  $("plexPromptPlex").onclick = () => plexChoice("plex");

  const fsPrompt = $("fsPrompt");
  let fsSite = null;
  function openFullscreenPrompt(site) {
    fsSite = site;
    $("fsPromptJust").textContent = `Just Open ${site.name}`;
    fsPrompt.showModal();
  }
  $("fsPromptGo").onclick = () => location.assign(fullscreenUrl(fsSite.id));
  $("fsPromptJust").onclick = () => {
    fsPromptShown = true; // only a choice counts; the X just closes it
    fsPrompt.close();
    go(fsSite.url);
  };

  // ---------- Tile press handling ----------
  // Outside edit mode: tap opens the site; long-press (or right-click) opens the
  // tile menu. In edit mode: tap edits; hold still ~half a second to lift a
  // tile, then drag to reorder. Moving before the hold completes scrolls.
  const HOLD_MS = 500;
  const SLOP_PX = 10;
  let press = null; // { tile, id, x, y, timer, lifted, moved, pointerId, grabX, grabY }
  let suppressClick = false;
  const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function endPress() {
    if (!press) return;
    clearTimeout(press.timer);
    cancelAnimationFrame(press.scrollFrame);
    press.tile.classList.remove("holding", "lifted", "dragging");
    press.tile.style.translate = "";
    grid.classList.remove("reordering");
    press = null;
  }

  // Where a tile sits in the layout, ignoring any animation offset.
  function layoutRect(tile) {
    const g = grid.getBoundingClientRect();
    return { left: g.left + tile.offsetLeft, top: g.top + tile.offsetTop, width: tile.offsetWidth, height: tile.offsetHeight };
  }

  // Keep the lifted tile under the finger, wherever its layout slot now is.
  function followFinger(e) {
    const r = layoutRect(press.tile);
    press.tile.style.translate = `${e.clientX - press.grabX - r.left}px ${e.clientY - press.grabY - r.top}px`;
  }

  // Move a tile in the DOM and slide the others to their new spots (FLIP).
  function moveTile(tile, target, after) {
    const others = [...grid.querySelectorAll(".tile:not(.add)")].filter((t) => t !== tile);
    const before = new Map(others.map((t) => [t, layoutRect(t)]));
    if (after) target.after(tile);
    else target.before(tile);
    if (reduceMotion()) return;
    for (const t of others) {
      const a = before.get(t), b = layoutRect(t);
      const dx = a.left - b.left, dy = a.top - b.top;
      if (!dx && !dy) continue;
      t.style.transition = "none";
      t.style.translate = `${dx}px ${dy}px`;
      t.getBoundingClientRect(); // apply the start position before animating
      t.style.transition = "";
      t.style.translate = "";
    }
  }

  grid.addEventListener("pointerdown", (e) => {
    const tile = e.target.closest(".tile:not(.add)");
    suppressClick = false; // a fresh press is never the tail of a long-press
    if (!tile || e.button > 0) return;
    endPress();
    press = { tile, id: tile.dataset.id, x: e.clientX, y: e.clientY, lifted: false, moved: false, pointerId: e.pointerId };
    if (editing || me.user) tile.classList.add("holding"); // slowly presses in while held
    press.timer = setTimeout(() => {
      if (!press) return;
      tile.classList.remove("holding");
      if (editing) {
        const r = layoutRect(tile);
        press.grabX = press.x - r.left;
        press.grabY = press.y - r.top;
        press.lifted = true;
        tile.classList.add("lifted");
        grid.classList.add("reordering");
        try { tile.setPointerCapture(press.pointerId); } catch {}
      } else if (me.user) {
        const id = press.id;
        suppressClick = true; // the release after a long-press isn't a tap
        endPress();
        openTileMenu(id);
      } else {
        return;
      }
      if (navigator.vibrate) navigator.vibrate(12);
    }, HOLD_MS);
  });

  // Drag the lifted tile to a screen point: follow it, and swap with whichever
  // tile's slot is under it (by layout, so tiles that are still sliding don't
  // cause back-and-forth swaps).
  function dragTo(pt) {
    followFinger(pt);
    const tiles = [...grid.querySelectorAll(".tile:not(.add)")];
    const over = tiles.find((t) => {
      if (t === press.tile) return false;
      const r = layoutRect(t);
      return pt.clientX >= r.left && pt.clientX <= r.left + r.width && pt.clientY >= r.top && pt.clientY <= r.top + r.height;
    });
    if (over) {
      moveTile(press.tile, over, tiles.indexOf(over) > tiles.indexOf(press.tile));
      try { press.tile.setPointerCapture(press.pointerId); } catch {} // moving it in the page drops capture
      followFinger(pt);
    }
  }

  // Holding a dragged tile near the top or bottom edge scrolls the page,
  // faster the closer it gets, even while the finger stays still.
  const EDGE_PX = 90;
  const MAX_SCROLL_PX = 18; // per frame
  function autoScroll() {
    if (!press || !press.dragPoint) return;
    const y = press.dragPoint.clientY;
    const scroller = document.scrollingElement;
    let step = 0;
    if (y > innerHeight - EDGE_PX) step = (y - (innerHeight - EDGE_PX)) / EDGE_PX;
    else if (y < EDGE_PX) step = -(EDGE_PX - y) / EDGE_PX;
    step = Math.round(Math.max(-1, Math.min(1, step)) * MAX_SCROLL_PX);
    if (step) {
      const before = scroller.scrollTop;
      scroller.scrollTop += step;
      if (scroller.scrollTop !== before) dragTo(press.dragPoint);
    }
    press.scrollFrame = requestAnimationFrame(autoScroll);
  }

  grid.addEventListener("pointermove", (e) => {
    if (!press) return;
    const dist = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    if (!press.lifted) {
      // Moved before the hold finished: it's a scroll, not a press.
      if (dist > SLOP_PX) endPress();
      return;
    }
    if (!press.moved && dist < SLOP_PX) return;
    if (!press.moved) press.scrollFrame = requestAnimationFrame(autoScroll);
    press.moved = true;
    press.tile.classList.add("dragging");
    press.dragPoint = { clientX: e.clientX, clientY: e.clientY };
    dragTo(press.dragPoint);
  });

  // A mouse drag would otherwise start the browser's own image drag and cancel the press.
  grid.addEventListener("dragstart", (e) => e.preventDefault());

  // Once a tile is lifted, stop the page from scrolling under the finger.
  grid.addEventListener("touchmove", (e) => {
    if (press && press.lifted) e.preventDefault();
  }, { passive: false });

  grid.addEventListener("pointerup", async () => {
    if (!press) return;
    const { id, lifted, moved, tile } = press;
    if (!editing || !lifted || !moved) {
      endPress();
      if (!editing) return; // taps outside edit mode are handled by "click"
      if (!lifted) return openSiteDialog(id); // quick tap in edit mode = edit
      return; // lifted and put back down
    }
    // Let go: glide into the new slot, then save the order.
    cancelAnimationFrame(press.scrollFrame);
    press = null;
    grid.classList.remove("reordering");
    tile.classList.remove("dragging");
    tile.classList.add("settling");
    tile.style.translate = "";
    await new Promise((r) => setTimeout(r, reduceMotion() ? 0 : 220));
    tile.classList.remove("lifted", "settling");
    const order = [...grid.querySelectorAll(".tile:not(.add)")].map((t) => t.dataset.id);
    await save(order.map((tid) => sites.find((s) => s.id === tid)));
  });

  grid.addEventListener("pointercancel", () => {
    const wasDragging = press && press.moved;
    endPress();
    if (wasDragging) render(); // put tiles back in their saved order
  });

  // Desktop right-click and the browser's own long-press menu.
  grid.addEventListener("contextmenu", (e) => {
    const tile = e.target.closest(".tile:not(.add)");
    if (!tile) return;
    e.preventDefault();
    if (editing || !me.user) return;
    endPress();
    suppressClick = true;
    openTileMenu(tile.dataset.id);
  });

  grid.addEventListener("click", (e) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const tile = e.target.closest(".tile:not(.add)");
    if (!tile || editing) return;
    const site = sites.find((s) => s.id === tile.dataset.id);
    if (site && !(frunk.party && frunk.party.tap(site))) launch(site);
  });

  // ---------- Tile menu (long-press) ----------
  const tileMenu = $("tileMenu");
  let menuId = null;
  function openTileMenu(id) {
    const site = sites.find((s) => s.id === id);
    if (!site || tileMenu.open) return; // long-press can also fire contextmenu
    menuId = id;
    $("tileMenuName").textContent = site.name;
    // Admins can copy their own tiles to other people (not tiles on the public default page).
    $("tileMenuSend").hidden = !me.user?.admin || editTarget === "default";
    $("tileMenuPlexAsk").hidden = !isPlexTile(site) || !store.lget("frunk-plex-choice");
    tileMenu.showModal();
  }
  $("tileMenuPlexAsk").onclick = () => {
    try { localStorage.removeItem("frunk-plex-choice"); } catch {}
    tileMenu.close();
    toast("Plex Will Ask About FSP Again");
  };
  $("tileMenuEdit").onclick = () => {
    tileMenu.close();
    openSiteDialog(menuId);
  };
  $("tileMenuArrange").onclick = () => {
    tileMenu.close();
    setEditing(true);
  };
  $("tileMenuSend").onclick = () => {
    tileMenu.close();
    openSendTile(menuId);
  };
  $("tileMenuRemove").onclick = async () => {
    const site = sites.find((s) => s.id === menuId);
    tileMenu.close();
    if (!site || !confirm(`Remove ${site.name} From Your Page?`)) return;
    await save(sites.filter((s) => s.id !== menuId));
  };

  // ---------- Edit mode ----------
  // editTarget: "mine" edits your own tiles; "default" (admin) edits the public page.
  // Meanwhile your own list waits in mySites, so going back never depends on a
  // reload (a failed one used to leave the public tiles to be saved as yours).
  let editTarget = "mine";
  let mySites = null;
  $("editBtn").onclick = () => setEditing(!editing);
  $("doneBtn").onclick = () => setEditing(false);

  function setEditing(on) {
    if (!on && editTarget === "default") {
      editTarget = "mine";
      sites = mySites;
      mySites = null;
    }
    editing = on;
    $("editBannerText").textContent = editTarget === "default"
      ? "Editing the Public Default Page · Tap a Tile to Edit · Drag to Reorder"
      : "Tap a Tile to Edit · Drag to Reorder";
    $("editBanner").classList.toggle("public", editTarget === "default");
    render();
  }

  // fresh: the tile just edited, whose icon Frunk fetches again (a changed icon shows now).
  async function save(next, fresh) {
    try {
      const q = fresh ? `?fresh=${encodeURIComponent(fresh)}` : "";
      sites = await api(`${editTarget === "default" ? "/api/default" : "/api/sites"}${q}`, { method: "PUT", body: JSON.stringify(next) });
    } catch (err) {
      toast(`Couldn't Save: ${err.message}`);
      if (err.status === 401) location.reload();
    }
    render();
  }

  // ---------- Accounts ----------
  let me = { user: null, google: false };

  // ---------- Profile circle color ----------
  // Each person picks the color of their initial circle (top bar + account menu).
  const AVATAR_DEFAULT = PALETTE[0];
  const avatarColor = () => (me.user && me.user.avatarColor) || AVATAR_DEFAULT;

  // photo: their Google profile photo, shown instead of the initial (account circles only).
  function paintAvatar(el, color, name = me.user && (me.user.name || me.user.email), photo = null) {
    el.style.background = photo ? `${color} url("${photo.replace(/"/g, "")}")` : color;
    el.classList.toggle("has-photo", !!photo);
    el.style.color = luminance(color) > 0.6 ? "#111" : "#fff";
    el.textContent = String(name || "?").trim().charAt(0).toUpperCase() || "?";
  }

  // Preset swatches plus a color wheel (the device's native picker), and with
  // auto ({ bg, fg }) a leading "Auto" swatch that picks null.
  // onPick(color, live) fires on every pick; live is true while dragging in the
  // wheel, when the caller must not rebuild the swatches or the picker closes.
  function renderColorSwatches(box, selected, onPick, auto = null) {
    box.replaceChildren();
    const isHex = (c) => /^#[0-9a-f]{6}$/i.test(c || "");
    const clearOn = () => box.querySelectorAll(".swatch.on").forEach((x) => x.classList.remove("on"));
    for (const color of auto ? [null, ...PALETTE] : PALETTE) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch" + (color === selected ? " on" : "");
      b.style.background = color || auto.bg;
      b.setAttribute("aria-label", color ? `Color ${color}` : "Automatic Color");
      if (!color) {
        b.textContent = "Auto";
        b.classList.add("auto");
        b.style.color = auto.fg;
      }
      b.onclick = () => {
        clearOn();
        b.classList.add("on");
        onPick(color, false);
      };
      box.append(b);
    }
    const custom = !!selected && !PALETTE.includes(selected);
    const wheel = document.createElement("label");
    wheel.className = "swatch wheel" + (custom ? " on" : "");
    wheel.setAttribute("aria-label", "Pick Any Color");
    if (custom) wheel.style.setProperty("--picked", selected);
    const input = document.createElement("input");
    input.type = "color";
    input.value = isHex(selected) ? selected : isHex(auto?.bg) ? auto.bg : PALETTE[0];
    input.oninput = () => {
      clearOn();
      wheel.classList.add("on");
      wheel.style.setProperty("--picked", input.value);
      onPick(input.value, true);
    };
    wheel.append(input);
    box.append(wheel);
  }

  const avatarDialog = $("avatarDialog");
  let avatarPicked = null;
  // welcome: the one-time "pick your color" after a new account's first sign-in.
  function openAvatarPicker(welcome = false) {
    avatarPicked = avatarColor();
    $("avatarTitle").textContent = welcome ? "Pick Your Color" : "Your Color";
    $("avatarIntro").hidden = !welcome;
    $("avatarCancel").textContent = welcome ? "Skip" : "Cancel";
    $("avatarCancel").onclick = welcome ? () => saveAvatar(AVATAR_DEFAULT) : () => avatarDialog.close();
    paintAvatar($("avatarPreview"), avatarPicked);
    renderColorSwatches($("avatarSwatches"), avatarPicked, (c) => {
      avatarPicked = c;
      paintAvatar($("avatarPreview"), c);
    });
    avatarDialog.showModal();
  }

  async function saveAvatar(color) {
    try {
      me.user = await api("/api/me", { method: "PUT", body: JSON.stringify({ avatarColor: color === AVATAR_DEFAULT ? null : color }) });
      avatarDialog.close();
      renderAccount();
      paintAvatar($("accountAvatar"), avatarColor(), undefined, me.user.picture);
    } catch (err) {
      toast(`Couldn't Save: ${err.message}`);
    }
  }
  $("avatarSave").onclick = () => saveAvatar(avatarPicked);

  function renderAccount() {
    const u = me.user;
    $("signInBtn").hidden = !!u;
    $("accountBtn").hidden = !u;
    $("editBtn").hidden = !u;
    if (u) paintAvatar($("accountBtn"), avatarColor(), undefined, u.picture);
  }

  const signInDialog = $("signInDialog");
  // Google (and email) or Plex, when both are on. Each side has its own QR code and code.
  let pairHere = false;
  function showSignInTab(tab) {
    const plex = tab === "plex";
    $("signInTabGoogle").setAttribute("aria-selected", String(!plex));
    $("signInTabPlex").setAttribute("aria-selected", String(plex));
    $("signInGoogle").hidden = plex;
    $("signInPlex").hidden = !plex;
    $("signInSubmit").hidden = plex;
    signInDialog.classList.toggle("with-pair", plex ? !IS_PHONE : pairHere);
    if (plex) startPlexCode();
    else stopPlexCode();
  }
  $("signInTabGoogle").onclick = () => { $("signInError").textContent = ""; showSignInTab("google"); };
  $("signInTabPlex").onclick = () => { $("signInError").textContent = ""; showSignInTab("plex"); };

  // Why a sign-in with Plex didn't work (codes from the server).
  const PLEX_ERRORS = {
    plex_no_access: "That Plex Account Can't See This Server. Ask the Owner to Share It With You.",
    plex_unconfirmed: "Confirm Your Email in Your Plex Account First, Then Try Again.",
    blocked: "This Account Is Blocked on Frunk.",
    plex_admin: "That Email Belongs to Frunk's Admin. Sign In Another Way.",
    plex_other: "That Email Already Uses a Different Plex Account Here.",
    plex_expired: "Plex Sign-In Took Too Long, Try Again.",
    plex_cancelled: "Plex Sign-In Was Cancelled.",
    plex_busy: "Too Many Attempts, Try Again Later.",
    plex_not_setup: "Plex Sign-In Isn't Set Up.",
    plex_failed: "Plex Sign-In Failed, Try Again.",
  };
  // Plex's 4-character code, for plex.tv/link: polls until it's entered there, while the
  // Plex side is showing. Going back and forth keeps the same code.
  let plexCode = null, plexTimer = null, plexTick = null, plexRenewals = 0;
  function stopPlexCode() {
    clearTimeout(plexTimer);
    clearInterval(plexTick);
    plexTimer = plexTick = null;
  }
  const plexShowing = () => signInDialog.open && !$("signInPlex").hidden;
  async function startPlexCode() {
    stopPlexCode();
    if (!plexCode || plexCode.until - Date.now() < 30_000) {
      plexCode = null;
      $("plexPair").hidden = true;
      try {
        const [r] = await Promise.all([api("/api/plex/code", { method: "POST", body: "{}" }), IS_PHONE ? null : loadQr()]);
        plexCode = { ...r, until: Date.now() + r.expiresIn * 1000 };
      } catch (err) {
        if (plexShowing()) $("signInError").textContent = err.message; // the button still works
        signInDialog.classList.remove("with-pair");
        return;
      }
      if (!plexShowing()) return;
    }
    stopPlexCode();
    const code = plexCode;
    $("plexPair").hidden = false;
    $("plexCode").textContent = code.code;
    $("plexQr").hidden = IS_PHONE; // it's the one that scans
    if (!IS_PHONE) {
      const qr = qrcode(0, "M");
      qr.addData(code.link);
      qr.make();
      $("plexQr").innerHTML = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
    }
    const link = Object.assign(document.createElement("a"), { href: code.link, target: "_blank", rel: "noopener", textContent: "plex.tv/link" });
    $("plexCodeHint").replaceChildren(IS_PHONE ? "Enter It at " : "Scan With Your Phone and Sign In to Plex There. Or Go to ", link, IS_PHONE ? " on Any Device." : " and Type the Code.");
    const tick = () => {
      const left = Math.max(0, code.until - Date.now());
      $("plexLeft").textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, "0")}`;
      $("plexBar").style.width = `${(left / (code.expiresIn * 1000)) * 100}%`;
    };
    tick();
    plexTick = setInterval(tick, 1000);
    const poll = async () => {
      const r = await api("/api/plex/code").catch(() => ({ status: "waiting" })); // network blip: keep waiting
      if (r.status === "approved") return location.replace("/");
      if (!plexShowing() || plexCode !== code) return;
      if (r.status === "waiting") return (plexTimer = setTimeout(poll, 2500));
      plexCode = null;
      if (r.status === "failed") $("signInError").textContent = PLEX_ERRORS[r.code] || PLEX_ERRORS.plex_failed;
      if (++plexRenewals <= 4) return startPlexCode();
      stopPlexCode();
      $("plexPair").hidden = true;
      signInDialog.classList.remove("with-pair");
    };
    plexTimer = setTimeout(poll, 2500);
  }
  signInDialog.addEventListener("close", stopPlexCode);

  function openSignIn(error = "", note = "", tab = "google") {
    $("signInForm").reset();
    $("signInNote").textContent = note;
    $("signInNote").hidden = !note;
    $("googleBtn").hidden = !me.google;
    $("gsiButton").hidden = true;
    $("orDivider").hidden = !me.google;
    $("signInError").textContent = error;
    // The QR code and its code beside the form, at once: anywhere but a phone (it's the one
    // that scans), and not on the phone that's approving a car.
    pairHere = !note && !IS_PHONE;
    $("signInPair").hidden = !pairHere;
    $("signInTabs").hidden = !me.plex;
    $("signInTabGoogle").textContent = me.google ? "Google" : "Email";
    plexRenewals = 0;
    signInDialog.showModal();
    showSignInTab(me.plex ? tab : "google");
    if (pairHere) { pairRenewals = 0; showPairCode(); }
    offerGoogleAccounts();
  }
  const IS_PHONE = /iPhone|iPod|Android.*Mobile|Mobile.*Firefox|Windows Phone/i.test(navigator.userAgent);

  // ---------- Google accounts already on this device ----------
  // Google's script shows a "Continue as <name>" button in the sign-in box and,
  // where the browser supports it (FedCM: Chrome, Android), a native account
  // sheet, so there's no typing and no trip to Google's sign-in page. The
  // plain "Continue with Google" link stays as the fallback.
  let gisLoading = null;
  function loadGoogleScript() {
    gisLoading ||= new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = resolve;
      s.onerror = () => { gisLoading = null; reject(new Error("Google Script Blocked")); };
      document.head.append(s);
    });
    return gisLoading;
  }

  async function offerGoogleAccounts() {
    if (!me.google || !me.googleClientId) return;
    try {
      await loadGoogleScript();
      const { nonce } = await api("/api/google/nonce", { method: "POST", body: "{}" });
      if (!signInDialog.open) return;
      const gid = window.google.accounts.id;
      gid.initialize({
        client_id: me.googleClientId,
        nonce,
        callback: async ({ credential }) => {
          try {
            await api("/api/google/onetap", { method: "POST", body: JSON.stringify({ credential }) });
            location.replace("/");
          } catch (err) {
            if (!signInDialog.open) signInDialog.showModal();
            $("signInError").textContent = err.message;
          }
        },
        context: "signin",
        use_fedcm_for_prompt: true,
        use_fedcm_for_button: true,
        cancel_on_tap_outside: false,
        itp_support: true,
      });
      const box = $("gsiButton");
      box.replaceChildren();
      box.hidden = false;
      gid.renderButton(box, {
        type: "standard", theme: "outline", size: "large", shape: "pill",
        text: "continue_with", logo_alignment: "center",
        width: Math.min(400, Math.max(200, box.clientWidth || 320)),
      });
      $("googleBtn").hidden = true;
      // The native sheet is browser UI, so it works over this dialog. Older
      // in-page prompts would sit behind the dialog, so only ask with FedCM.
      if ("IdentityCredential" in window) gid.prompt();
    } catch {
      $("gsiButton").hidden = true;
      $("googleBtn").hidden = !me.google;
    }
  }
  signInDialog.addEventListener("close", () => {
    try { window.google?.accounts.id.cancel(); } catch {}
  });
  // The car (and other big touch screens) sign in by phone first, like a
  // streaming device; phones and desktops get the normal sign-in box.
  // (Big-touchscreen check covers the car until Tesla detection is confirmed.)
  $("signInBtn").onclick = () => openSignIn();
  let misses = 0;
  $("signInForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ email: f.email.value, password: f.password.value }) });
      location.replace("/");
    } catch (err) {
      $("signInError").textContent = err.message;
      if (++misses >= 3) $("forgotBtn").classList.add("stand-out");
    }
  };
  // Forgot password: a reset link by email (accounts made from an invite link).
  $("forgotBtn").onclick = () => {
    const f = $("forgotForm");
    f.email.value = $("signInForm").email.value;
    $("forgotSaid").textContent = "";
    $("signInDialog").close();
    $("forgotDialog").showModal();
  };
  $("forgotForm").onsubmit = async (e) => {
    e.preventDefault();
    const email = e.target.email.value;
    try {
      const r = await api("/api/forgot", { method: "POST", body: JSON.stringify({ email }) });
      $("forgotSaid").textContent = r.noEmail
        ? "Email Isn't Set Up on This Frunk. Ask the Person Who Invited You to Send a New Password Link."
        : `If ${email} Has a Password for Frunk, a Link to Choose a New One Is on Its Way. Check Your Email (and Spam).`;
    } catch (err) {
      $("forgotSaid").textContent = err.message;
    }
  };

  const accountDialog = $("accountDialog");
  $("accountBtn").onclick = () => {
    $("accountName").textContent = me.user.name;
    $("accountEmail").textContent = me.user.email;
    $("editDefaultBtn").hidden = !me.user.admin;
    $("peopleBtn").hidden = !me.user.admin;
    $("accessBtn").hidden = !me.user.admin;
    $("passwordBtn").hidden = !me.user.password;
    $("appVersion").textContent = me.version ? `Version ${me.version}${me.build ? ` · Build ${me.build}` : ""}` : "";
    paintAvatar($("accountAvatar"), avatarColor(), undefined, me.user.picture);
    accountDialog.showModal();
  };
  $("accountAvatar").onclick = () => openAvatarPicker();
  // Your name shows in the account menu and as "<name> via Frunk" on invite emails.
  $("renameBtn").onclick = async () => {
    const name = prompt("Your Name (Shown on Invites You Send):", me.user.name);
    if (name === null || !name.trim()) return;
    try {
      me.user = await api("/api/me", { method: "PUT", body: JSON.stringify({ name }) });
      $("accountName").textContent = me.user.name;
      renderAccount();
    } catch (err) {
      toast(err.message);
    }
  };
  // Where they're signed in: each browser, phone and car, what it is, how and when it
  // signed in, when it was last used and from what network. Sign one out, or all others.
  const HOW = { google: "With Google", plex: "With Plex", password: "With a Password", invite: "From an Invite Link", phone: "With a Phone" };
  // Line icons, drawn like the rest (24 x 24, stroked in style.css).
  const KIND = {
    car: '<path d="M5 11l1.6-4.4A2.4 2.4 0 0 1 8.9 5h6.2a2.4 2.4 0 0 1 2.3 1.6L19 11"/><path d="M3 17v-3.5A2.5 2.5 0 0 1 5.5 11h13a2.5 2.5 0 0 1 2.5 2.5V17z"/><path d="M5.5 17v2M18.5 17v2M6.8 14h.01M17.2 14h.01"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    tablet: '<rect x="4.5" y="2.5" width="15" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    computer: '<rect x="4" y="5" width="16" height="11" rx="1.8"/><path d="M2 19.5h20"/>',
  };
  async function loadDevices() {
    const list = $("devicesList");
    const ago = (t) => {
      const m = Math.round((Date.now() - t) / 60_000);
      return m < 2 ? "Just Now" : m < 60 ? `${m} Min Ago` : m < 48 * 60 ? `${Math.round(m / 60)} Hr Ago` : `${Math.round(m / 1440)} Days Ago`;
    };
    const day = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
    const line = (...parts) => parts.filter(Boolean).join(" · ");
    try {
      const { sessions } = await api("/api/me/sessions");
      const here = sessions.find((s) => s.current);
      list.replaceChildren(...sessions.map((s) => {
        const d = s.device;
        const row = document.createElement("div");
        row.className = "person device-row" + (s.current ? " current" : "");
        const icon = Object.assign(document.createElement("span"), { className: "device-icon", innerHTML: `<svg viewBox="0 0 24 24" aria-hidden="true">${(d && KIND[d.kind]) || KIND.computer}</svg>` });
        const text = document.createElement("div");
        text.className = "device-text";
        text.append(Object.assign(document.createElement("b"), { textContent: d ? titleCase(line(d.name, d.browser)) : "A Browser" }));
        for (const t of [
          line(s.current && "This One", d?.os),
          s.created && `Signed In ${s.how ? `${HOW[s.how]} ` : ""}${day(s.created)}`,
          line(!s.current && s.seen && `Last Used ${ago(s.seen)}`, s.ip && (!s.current && here?.ip === s.ip ? "Same Network as This One" : `From ${s.ip}`)),
        ]) if (t) text.append(Object.assign(document.createElement("span"), { className: "hint", textContent: t }));
        row.append(icon, text);
        if (!s.current) {
          const b = Object.assign(document.createElement("button"), { type: "button", className: "pill", textContent: "Sign Out" });
          b.onclick = async () => { b.disabled = true; await api(`/api/me/sessions/${s.id}`, { method: "DELETE" }).catch((e) => toast(e.message)); loadDevices(); };
          row.append(b);
        }
        return row;
      }));
      $("devicesOthers").hidden = sessions.length < 2;
    } catch (err) {
      list.textContent = err.message;
    }
  }
  $("devicesBtn").onclick = () => { accountDialog.close(); $("devicesList").textContent = "Loading…"; $("devicesDialog").showModal(); loadDevices(); };
  $("devicesOthersBtn").onclick = async () => {
    if (!confirm("Sign Out Every Other Browser, Phone and Car?")) return;
    await api("/api/me/sessions", { method: "DELETE" }).catch((e) => toast(e.message));
    loadDevices();
  };

  // Their own password (accounts that sign in with an email and password; Google ones
  // have none). Other devices are signed out.
  $("passwordBtn").onclick = () => {
    accountDialog.close();
    const f = $("passwordForm");
    f.reset();
    f.username.value = me.user.email;
    $("passwordError").textContent = "";
    $("passwordDialog").showModal();
  };
  $("passwordForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.password.value !== f.again.value) return ($("passwordError").textContent = "Those Passwords Don't Match.");
    try {
      await api("/api/me/password", { method: "PUT", body: JSON.stringify({ current: f.current.value, password: f.password.value }) });
      $("passwordDialog").close();
      toast("Password Saved. Your Other Devices Are Signed Out.");
    } catch (err) {
      $("passwordError").textContent = err.message;
    }
  };
  $("signOutBtn").onclick = async () => {
    await api("/api/logout", { method: "POST" }).catch(() => {});
    location.replace("/");
  };
  $("editDefaultBtn").onclick = async () => {
    accountDialog.close();
    try {
      const list = await api("/api/default");
      if (editTarget === "mine") mySites = sites;
      editTarget = "default";
      sites = list;
      setEditing(true);
    } catch (err) {
      toast(err.message);
    }
  };

  // Invite links: /?invite=<token> → create an account or set a password.
  const signupDialog = $("signupDialog");
  const signupForm = $("signupForm");
  const signup = { token: "", email: "", color: AVATAR_DEFAULT };
  const paintSignup = () => paintAvatar($("signupAvatar"), signup.color, signupForm.name.value || signup.email);
  async function openInvite(token) {
    let info;
    try {
      info = await api(`/api/invite/${encodeURIComponent(token)}`);
    } catch (err) {
      toast(err.message, 5000);
      return;
    }
    signupForm.reset();
    $("signupError").textContent = "";
    $("signupTitle").textContent = info.existing ? "Set a New Password" : "Join Frunk";
    $("signupIntro").textContent = info.existing
      ? `Choose a New Password for ${info.email}.`
      : `You've Been Invited as ${info.email}. Pick a Password, or Sign In With Google Using That Address.`;
    $("signupNameRow").hidden = info.existing;
    $("signupColorRow").hidden = info.existing;
    Object.assign(signup, { token, email: info.email, color: AVATAR_DEFAULT });
    renderColorSwatches($("signupSwatches"), signup.color, (c) => { signup.color = c; paintSignup(); });
    paintSignup();
    $("signupGoogle").hidden = !me.google || info.existing;
    $("signupSubmit").textContent = info.existing ? "Save Password" : "Create Account";
    signupDialog.showModal();
  }
  signupForm.name.oninput = paintSignup;
  signupForm.onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("/api/signup", { method: "POST", body: JSON.stringify({ token: signup.token, name: f.name.value, password: f.password.value, avatarColor: signup.color }) });
      location.replace("/");
    } catch (err) {
      $("signupError").textContent = err.message;
    }
  };

  // ---------- Sign in with your phone ----------
  // Car side: the sign-in box shows a QR code + short code and polls until a phone approves
  // it, swapping in a fresh code whenever one expires (codes live 10 minutes), like pairing
  // a streaming device.
  let pairTimer = null, pairTick = null;
  function stopPairing() {
    clearTimeout(pairTimer);
    clearInterval(pairTick);
    pairTimer = pairTick = null;
  }
  let pairRenewals = 0;

  // Only the car's sign-in screen draws QR codes, so the library loads on first use.
  let qrReady = null;
  function loadQr() {
    qrReady ||= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `/vendor/qrcode.min.js?v=${ASSET_V}`;
      script.onload = resolve;
      script.onerror = () => {
        qrReady = null;
        reject(new Error("Couldn't Load the QR Code. Try Again."));
      };
      document.head.append(script);
    });
    return qrReady;
  }

  async function showPairCode() {
    stopPairing();
    let pair;
    try {
      [pair] = await Promise.all([api("/api/pair/start", { method: "POST", body: "{}" }), loadQr()]);
    } catch (err) {
      $("signInPair").hidden = true; // the form still works
      pairHere = false;
      if (!plexShowing()) signInDialog.classList.remove("with-pair");
      return;
    }
    if (!signInDialog.open) return;
    const qr = qrcode(0, "M");
    qr.addData(pair.link);
    qr.make();
    $("pairQr").innerHTML = qr.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
    $("pairCode").textContent = fmtCode(pair.code);
    $("pairHost").textContent = `${location.host}/pair`;
    // How long the code has left.
    const until = Date.now() + (pair.expiresIn || 600) * 1000;
    const tick = () => {
      const left = Math.max(0, until - Date.now());
      $("pairLeft").textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, "0")}`;
      $("pairBar").style.width = `${(left / ((pair.expiresIn || 600) * 1000)) * 100}%`;
    };
    tick();
    pairTick = setInterval(tick, 1000);
    const poll = async () => {
      let r;
      try {
        r = await api(`/api/pair/poll/${pair.id}`);
      } catch {
        r = { status: "pending" }; // network blip: keep waiting
      }
      if (!signInDialog.open) return;
      if (r.status === "approved") return location.replace("/");
      if (r.status === "denied") {
        toast("Sign-In Was Cancelled on the Phone.", 4000);
        return showPairCode();
      }
      if (r.status === "expired") {
        // Keep the screen useful: a new code, up to an hour of waiting.
        if (++pairRenewals <= 6) return showPairCode();
        $("signInPair").hidden = true;
        pairHere = false;
        if (!plexShowing()) signInDialog.classList.remove("with-pair");
        return;
      }
      pairTimer = setTimeout(poll, 2000);
    };
    pairTimer = setTimeout(poll, 2000);
  }
  signInDialog.addEventListener("close", stopPairing);

  // Phone side: approve a code (from the QR link, or typed in).
  const approveDialog = $("approveDialog");
  let approveCode = "";
  function openApprove(code) {
    approveCode = cleanCode(code);
    $("approveCode").textContent = fmtCode(approveCode);
    $("approveWho").textContent = me.user.email;
    $("approveError").textContent = "";
    approveDialog.showModal();
  }
  const sendApproval = (b, action) => pressed(b, async () => {
    try {
      await api(`/api/pair/${action}`, { method: "POST", body: JSON.stringify({ code: approveCode }) });
      approveDialog.close();
      toast(action === "approve" ? "Your Car Is Signed In." : "Cancelled.", 4000);
    } catch (err) {
      $("approveError").textContent = err.message;
    }
  });
  $("approveOk").onclick = (e) => sendApproval(e.currentTarget, "approve");
  $("approveDeny").onclick = (e) => sendApproval(e.currentTarget, "deny");

  const enterCodeDialog = $("enterCodeDialog");
  function openEnterCode() {
    $("enterCodeForm").reset();
    enterCodeDialog.showModal();
  }
  $("enterCodeForm").onsubmit = (e) => {
    e.preventDefault();
    const code = e.target.code.value;
    enterCodeDialog.close();
    openApprove(code);
  };

  // ---------- Admin: people ----------
  const peopleDialog = $("peopleDialog");
  $("peopleBtn").onclick = () => { accountDialog.close(); pickedTiles.clear(); renderInviteTiles(); openPeople(); };

  // Emailed if the server could send it; otherwise copy the link to share by hand.
  function deliverInvite(inv) {
    if (inv.emailed) toast(`Invite Emailed to ${inv.email}`, 4000);
    else {
      copyLink(inv.link);
      if (inv.emailError) toast(`Couldn't Email It (${inv.emailError}). Link Copied Instead.`, 6000);
    }
  }

  const copyLink = (link) => copyText(link, "Invite Link Copied", "Copy This Invite Link:");

  // Frunk's own address, for anyone already invited (one for everyone, not per invite).
  const appUrl = () => `${location.origin}/`;
  $("shareApp").onclick = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: "Frunk", url: appUrl() }); return; } catch (err) { if (err.name === "AbortError") return; }
    }
    copyText(appUrl(), "Link Copied", "Copy Frunk's Address:");
  };
  $("copyApp").onclick = () => copyText(appUrl(), "Link Copied", "Copy Frunk's Address:");

  // Copies text and toasts okMsg; true if it reached the clipboard. Without
  // clipboard access, shows it in a prompt to copy by hand.
  async function copyText(text, okMsg, promptMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
      return true;
    } catch {
      prompt(promptMsg, text);
      return false;
    }
  }

  const fmtDate = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });

  // ---------- Frunk Access: connected apps (in People) ----------
  function showAccessKey(r) {
    $("accessKey").hidden = false;
    $("accessKeyFor").textContent = r.app.name;
    $("accessKeyValue").value = r.key;
    $("accessKeyValue").select();
  }
  async function renderAccess() {
    let apps;
    try { apps = await api("/api/admin/access"); } catch { return; }
    const list = $("accessList");
    list.replaceChildren();
    for (const a of apps) {
      const r = document.createElement("div");
      r.className = "person";
      const text = document.createElement("div");
      const t = document.createElement("div");
      t.className = "person-name";
      t.textContent = a.name;
      const st = document.createElement("div");
      st.className = "hint";
      st.textContent = `${a.origin} · ${a.people} ${a.people === 1 ? "Person" : "People"}${a.used ? ` · Last Used ${fmtDate(a.used)}` : ""}`;
      text.append(t, st);
      const acts = document.createElement("div");
      acts.className = "person-actions";
      const btn = (label, cls, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = `pill small ${cls}`; b.textContent = label; b.onclick = () => pressed(b, fn); acts.append(b); };
      btn("New Key", "", async () => {
        if (!confirm(`Make a New Key for ${a.name}? The Old One Stops Working, So ${a.name} Needs the New One.`)) return;
        showAccessKey(await api(`/api/admin/access/${a.id}/rekey`, { method: "POST", body: "{}" }));
      });
      btn("Remove", "danger", async () => {
        if (!confirm(`Disconnect ${a.name}? People It Already Let In Keep Their Accounts There.`)) return;
        await api(`/api/admin/access/${a.id}`, { method: "DELETE" });
        renderAccess();
      });
      r.append(text, acts);
      list.append(r);
    }
  }
  $("accessAdd").onclick = () => pressed($("accessAdd"), async () => {
    const r = await api("/api/admin/access", { method: "POST", body: JSON.stringify({ name: $("accessName").value, address: $("accessAddress").value }) });
    $("accessName").value = ""; $("accessAddress").value = "";
    showAccessKey(r);
    renderAccess();
  });
  $("accessKeyCopy").onclick = () => { navigator.clipboard?.writeText($("accessKeyValue").value).then(() => toast("Key Copied."), () => {}); };

  // App access (Frunk Access), admin only: its own sheet from the account menu.
  $("accessBtn").onclick = () => {
    accountDialog.close();
    $("accessKey").hidden = true;
    $("accessList").textContent = "Loading…";
    $("accessDialog").showModal();
    void renderAccess();
  };

  // Blocked: signed out everywhere, and no way in (Google, password or Plex).
  async function setBlocked(email, blocked) {
    if (blocked && !confirm(`Block ${email}? They're Signed Out Everywhere and Can't Sign In Until You Unblock Them.`)) return;
    await api("/api/admin/blocked", { method: "POST", body: JSON.stringify({ email, blocked }) });
    $("blockEmail").value = "";
    toast(blocked ? `Blocked ${email}` : `Unblocked ${email}`);
    openPeople();
  }
  $("blockBtn").onclick = () => $("blockEmail").value.trim() && pressed($("blockBtn"), () => setBlocked($("blockEmail").value.trim(), true));
  $("blockEmail").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("blockBtn").click(); } }; // not the Invite button

  async function openPeople() {
    let data;
    try {
      data = await api("/api/admin/people");
    } catch (err) {
      return toast(err.message);
    }
    const list = $("peopleList");
    list.replaceChildren();
    // badge: [label, kind] where kind is "joined" | "invited" | "expired"
    // On a phone each is one slim line (name, email); a tap on it opens the rest: how they
    // sign in, their tiles, and the buttons.
    const row = (title, email, more, actions, badge = null) => {
      const r = document.createElement("div");
      r.className = `person ${badge ? badge[1] : ""}`;
      const text = document.createElement("div");
      const t = document.createElement("div");
      t.className = "person-name";
      t.append(Object.assign(document.createElement("span"), { textContent: title }));
      if (badge) {
        const b = document.createElement("span");
        b.className = `badge-pill ${badge[1]}`;
        b.textContent = badge[0];
        t.append(b);
      }
      const st = document.createElement("div");
      st.className = "hint";
      if (email) st.append(Object.assign(document.createElement("span"), { className: "person-email", textContent: email }));
      st.append(Object.assign(document.createElement("span"), { className: "person-more", textContent: more }));
      text.append(t, st);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "person-toggle";
      toggle.setAttribute("aria-label", `Details for ${title}`);
      toggle.setAttribute("aria-expanded", "false");
      toggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
      toggle.onclick = () => toggle.setAttribute("aria-expanded", String(r.classList.toggle("open")));
      const acts = document.createElement("div");
      acts.className = "person-actions";
      for (const [label, cls, fn, done] of actions) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `pill small ${cls}`;
        b.textContent = label;
        b.onclick = () => pressed(b, fn, done);
        acts.append(b);
      }
      r.append(text, toggle, acts);
      list.append(r);
    };
    $("inviteHint").textContent = data.email
      ? "We'll Email Them a Link to Join. They Can Also Just Sign In With Google Using That Email."
      : "Email Isn't Set Up, So the Invite Link Is Copied for You to Send. They Can Also Sign In With Google Using That Email.";
    for (const u of data.users) {
      const how = [u.google && "Google", u.plex && "Plex", u.password && "Password"].filter(Boolean).join(" + ") || "Not Signed In Yet";
      const actions = [];
      if (!u.admin) {
        actions.push(["Reset Password", "", async () => {
          const inv = await api("/api/admin/invites", { method: "POST", body: JSON.stringify({ email: u.email }) });
          deliverInvite(inv);
          openPeople();
        }]);
        actions.push([u.blocked ? "Unblock" : "Block", "", () => setBlocked(u.email, !u.blocked)]);
        actions.push(["Remove", "danger", async () => {
          if (!confirm(`Remove ${u.email} and Their Tiles?${me.plex ? " They Can Join Again With Plex While Your Server Is Shared With Them. To Keep Them Out, Use Block." : ""}`)) return;
          await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
          openPeople();
        }]);
      }
      row(`${u.name}${u.admin ? " · Admin" : ""}`, u.email, `${how} · ${u.tiles} ${u.tiles === 1 ? "Tile" : "Tiles"}`, actions, u.blocked ? ["Blocked", "expired"] : ["Joined", "joined"]);
    }
    for (const email of data.blocked) row(email, "", "Can't Join or Sign In", [["Unblock", "", () => setBlocked(email, false)]], ["Blocked", "expired"]);
    $("blockSection").hidden = !me.plex;
    for (const i of data.invites) {
      const carries = i.tiles && i.tiles.length ? ` · With ${i.tiles.join(", ")}` : "";
      if (i.expired) {
        row(i.email, "", `${i.existing ? "Password Reset Link" : "Invite"} Expired ${fmtDate(i.expires)}${carries}`, [
          ["Re-invite", "", async () => {
            try {
              deliverInvite(await api(`/api/admin/invites/${i.id}/renew`, { method: "POST", body: "{}" }));
            } catch (err) {
              toast(err.message, 5000);
            }
            openPeople();
          }],
          ["Remove", "danger", async () => {
            await api(`/api/admin/invites/${i.id}`, { method: "DELETE" });
            openPeople();
          }],
        ], ["Expired", "expired"]);
        continue;
      }
      row(i.email, "", `${i.existing ? "Password Reset Link · " : ""}Expires ${fmtDate(i.expires)}${carries}`, [
        ...(data.email ? [["Resend Email", "", async () => {
          await api(`/api/admin/invites/${i.id}/resend`, { method: "POST", body: "{}" });
          toast(`Emailed ${i.email} Again`);
          return true;
        }, "Sent ✓"]] : []),
        ["Cancel", "danger", async () => {
          await api(`/api/admin/invites/${i.id}`, { method: "DELETE" });
          openPeople();
        }],
      ], [i.existing ? "Reset" : "Invited", "invited"]);
    }
    if (!peopleDialog.open) peopleDialog.showModal();
  }

  // Your own tiles, as toggles: picked ones get added to the invitee's page.
  const pickedTiles = new Set();
  async function renderInviteTiles() {
    const box = $("inviteTiles");
    box.replaceChildren();
    let mine = [];
    try {
      mine = await api("/api/sites");
    } catch {}
    for (const t of mine) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "invite-tile" + (pickedTiles.has(t.id) ? " on" : "");
      const { bg } = cardColors(t);
      b.style.setProperty("--card", bg);
      if (t.art && t.art.type === "image") {
        const img = new Image();
        img.alt = "";
        img.src = t.art.src;
        b.append(img);
      } else if (t.art && t.art.type === "mark") {
        b.append(markEl(t.art.slug, cardColors(t).fg));
      } else {
        b.append(tileArt(t, "#fff", null)); // the site's own icon, like on the main page
      }
      const label = document.createElement("span");
      label.textContent = t.name;
      b.append(label);
      b.onclick = () => {
        if (pickedTiles.has(t.id)) pickedTiles.delete(t.id);
        else pickedTiles.add(t.id);
        b.classList.toggle("on");
      };
      box.append(b);
    }
  }

  $("inviteForm").onsubmit = async (e) => {
    e.preventDefault();
    const input = e.target.email;
    try {
      const inv = await api("/api/admin/invites", {
        method: "POST",
        body: JSON.stringify({ email: input.value, tiles: [...pickedTiles] }),
      });
      input.value = "";
      pickedTiles.clear();
      renderInviteTiles();
      if (inv.existing) {
        // Already on Frunk: the picked tiles were added to their page instead.
        const n = inv.sent.length;
        toast(n ? `Already on Frunk: Added ${n} ${n === 1 ? "Tile" : "Tiles"} to Their Page` : "Already on Frunk: They Have These Tiles", 4000);
      } else deliverInvite(inv);
      openPeople();
    } catch (err) {
      toast(err.message);
    }
  };

  // A person as a big toggle with a check on the right (sending a tile, picking co-pilots).
  // name: what goes in the name line (text, and maybe their dot).
  function personToggle({ name, hint, pressed, disabled = false, onClick }) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "send-person";
    b.disabled = disabled;
    b.setAttribute("aria-pressed", String(pressed));
    const text = document.createElement("span");
    text.className = "send-person-text";
    const line = document.createElement("span");
    line.className = "person-name";
    line.append(...name);
    text.append(line);
    if (hint) text.append(Object.assign(document.createElement("span"), { className: "hint", textContent: hint }));
    const check = document.createElement("span");
    check.className = "send-check";
    b.append(text, check);
    b.onclick = onClick;
    return b;
  }

  // ---------- Admin: send a tile to other people's pages ----------
  // People are big toggles; Send copies the tile onto each picked person's page.
  const sendDialog = $("sendDialog");
  const sendTo = new Set();
  let sendTileId = null;
  async function openSendTile(id) {
    const site = sites.find((s) => s.id === id);
    if (!site) return;
    let data;
    try {
      data = await api(`/api/admin/people?tile=${encodeURIComponent(id)}`);
    } catch (err) {
      return toast(err.message);
    }
    sendTileId = id;
    sendTo.clear();
    $("sendTitle").textContent = `Send ${site.name} to…`;
    const others = data.users.filter((u) => u.email !== me.user.email);
    $("sendHint").textContent = others.length
      ? "It's Added to the End of Their Page. They Can Move or Remove It Like Any Tile."
      : "No One Else Has Joined Yet. Invite People From People in Your Account Menu.";
    const list = $("sendPeople");
    list.replaceChildren();
    for (const u of others) {
      // Someone who already has it: checked, and nothing to send.
      if (u.has) {
        const had = personToggle({ name: [u.name || u.email], hint: `${u.email} · Has It`, pressed: true, disabled: true, onClick: () => {} });
        had.classList.add("has-it");
        list.append(had);
        continue;
      }
      const b = personToggle({
        name: [u.name || u.email], hint: u.email, pressed: false,
        onClick: () => {
          if (sendTo.has(u.id)) sendTo.delete(u.id);
          else sendTo.add(u.id);
          b.setAttribute("aria-pressed", String(sendTo.has(u.id)));
          updateSendButton();
        },
      });
      list.append(b);
    }
    updateSendButton();
    sendDialog.showModal();
  }
  function updateSendButton() {
    $("sendGo").disabled = !sendTo.size;
    $("sendGo").textContent = sendTo.size > 1 ? `Send to ${sendTo.size} People` : "Send";
  }
  // "Ana", "Ana and Bo", "Ana, Bo and Cy"
  const nameList = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
  $("sendGo").onclick = () => pressed($("sendGo"), async () => {
    const r = await api("/api/admin/send-tile", { method: "POST", body: JSON.stringify({ tile: sendTileId, to: [...sendTo] }) });
    sendDialog.close();
    const parts = [];
    if (r.sent.length) parts.push(`Sent to ${nameList(r.sent)}`);
    if (r.had.length) parts.push(`${nameList(r.had)} Already ${r.had.length === 1 ? "Has" : "Have"} It`);
    if (r.full.length) parts.push(`${nameList(r.full)} ${r.full.length === 1 ? "Has" : "Have"} a Full Page`);
    toast(parts.join(" · ") || "Nothing Was Sent", 4000);
  });

  // ---------- Add / edit dialog ----------
  const urlInput = siteForm.querySelector("[name=url]");
  const nameInput = siteForm.querySelector("[name=name]");
  const iconInput = siteForm.querySelector("[name=icon]");
  const swatches = $("swatches");
  const logoBox = $("logoOptions");
  let chosenColor = null;
  let chosenLogo = null; // brand slug, "di:<name>", "none", or null for automatic
  let logoChoices = [];
  let autoArt = null; // what "Auto" would show for the current name + address
  let previewRetried = null; // the preview logo already asked for again (refreshDraft)
  let logoSeq = 0;
  let draftId = null;

  // ---------- Live preview of the tile being edited ----------
  // The art the tile would get right now, from the current picks in the dialog.
  function draftArt() {
    const icon = normalizeUrl(iconInput.value);
    if (icon) {
      const offered = logoChoices.find((o) => o.kind === "image" && o.src === icon);
      return { type: "image", src: offered ? offered.preview : `/api/preview-url?u=${encodeURIComponent(icon)}` };
    }
    if (chosenLogo === "none") return null;
    if (chosenLogo && chosenLogo.startsWith("di:")) return { type: "image", src: `/api/dash/${chosenLogo.slice(3)}` };
    if (chosenLogo) {
      const opt = logoChoices.find((o) => o.kind === "brand" && o.slug === chosenLogo);
      const saved = sites.find((x) => x.id === draftId);
      const hex = opt ? opt.hex : saved && saved.art && saved.art.slug === chosenLogo ? saved.art.hex : null;
      return hex ? { type: "mark", slug: chosenLogo, hex } : null;
    }
    return autoArt;
  }

  function draftSite() {
    return {
      id: draftId,
      name: nameInput.value.trim() || "New Site",
      url: normalizeUrl(urlInput.value) || "https://example.com",
      color: chosenColor || undefined,
      art: draftArt() || undefined,
    };
  }

  // Redraws the preview card and the Auto swatch. Full-color logos are sampled
  // for their tint first, then everything redraws once the color is known.
  function refreshDraft() {
    const draft = draftSite();
    const art = draft.art;
    if (art && art.type === "image" && !tintCache.has(art.src)) {
      const probe = new Image();
      probe.onload = () => {
        tintOf(probe, art.src);
        if (draftArt()?.src === art.src) refreshDraft();
      };
      probe.src = art.src;
    }
    const card = $("tilePreview");
    card.replaceChildren(tileArt(draft, paintCard(card, draft), null));
    // A logo the box offered can stop loading if Frunk restarted meanwhile (what it
    // may fetch is kept in memory): ask for the logos again, once, and redraw.
    const logo = card.querySelector("img");
    if (logo && art && art.type === "image" && art.src.startsWith("/api/preview?")) {
      logo.onerror = () => {
        if (previewRetried === art.src) return;
        previewRetried = art.src;
        loadLogoOptions();
      };
    }
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = draft.name;
    card.append(name);
    renderSwatches(draft);
  }

  function renderLogoOptions() {
    logoBox.replaceChildren();
    const icon = iconInput.value.trim();
    const add = (label, selected, onPick, build) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "logo-option" + (selected ? " on" : "");
      b.setAttribute("aria-label", label);
      build(b);
      b.onclick = () => { onPick(); renderLogoOptions(); refreshDraft(); };
      logoBox.append(b);
    };
    add("Automatic Logo", !icon && !chosenLogo, () => { chosenLogo = null; iconInput.value = ""; },
      (b) => { b.classList.add("text"); b.textContent = "Auto"; });
    for (const opt of logoChoices) {
      if (opt.kind === "brand") {
        add(`${opt.slug} Logo`, !icon && chosenLogo === opt.slug, () => { chosenLogo = opt.slug; iconInput.value = ""; }, (b) => {
          const { bg, fg } = cardColors({ url: urlInput.value || "x", art: { type: "mark", ...opt } });
          b.style.background = bg;
          b.append(markEl(opt.slug, fg));
        });
      } else if (opt.kind === "dash") {
        const value = `di:${opt.name}`;
        add(`${opt.name} Logo`, !icon && chosenLogo === value, () => { chosenLogo = value; iconInput.value = ""; }, (b) => {
          const img = new Image();
          img.alt = "";
          img.onload = () => (b.style.background = tintOf(img, opt.preview).bg);
          img.src = opt.preview;
          b.append(img);
        });
      } else {
        add("Logo From Site", icon === opt.src, () => { iconInput.value = opt.src; chosenLogo = null; }, (b) => {
          const img = new Image();
          img.alt = "";
          img.src = opt.preview;
          img.onerror = () => b.remove();
          b.append(img);
        });
      }
    }
    add("Plain Icon, No Brand Logo", !icon && chosenLogo === "none", () => { chosenLogo = "none"; iconInput.value = ""; },
      (b) => { b.classList.add("text"); b.textContent = "Simple"; });
    if (logoBox.dataset.loading) {
      const spin = document.createElement("span");
      spin.className = "hint";
      spin.textContent = "Finding Logos…";
      logoBox.append(spin);
    }
  }

  // No known logo for this site: Auto takes the site's own icon instead of a letter. One
  // icon: that one. Two of the same picture at different sizes: the bigger. Different
  // pictures: the site's first (its best by what it says about them).
  async function siteIconPick(options) {
    const imgs = options.filter((o) => o.kind === "image");
    if (!imgs.length) return null;
    const loaded = (await Promise.all(imgs.map((o) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ o, img });
      img.onerror = () => resolve(null);
      img.src = o.preview;
    })))).filter(Boolean);
    if (!loaded.length) return null;
    const thumb = (img) => {
      const c = document.createElement("canvas");
      c.width = c.height = 16;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 16, 16);
      return ctx.getImageData(0, 0, 16, 16).data;
    };
    const same = (a, b) => {
      try {
        const x = thumb(a), y = thumb(b);
        let d = 0;
        for (let i = 0; i < x.length; i++) d += Math.abs(x[i] - y[i]);
        return d / x.length < 24;
      } catch { return false; }
    };
    const area = (img) => (img.naturalWidth || 0) * (img.naturalHeight || 0);
    let best = loaded[0];
    for (const l of loaded.slice(1)) if (same(best.img, l.img) && area(l.img) > area(best.img)) best = l;
    return { type: "image", src: best.o.preview, pick: best.o.src };
  }

  async function loadLogoOptions() {
    const url = normalizeUrl(urlInput.value);
    logoChoices = [];
    if (!url) return renderLogoOptions();
    const seq = ++logoSeq;
    logoBox.dataset.loading = "1";
    renderLogoOptions();
    try {
      const r = await api("/api/logo-options", { method: "POST", body: JSON.stringify({ url, name: nameInput.value }) });
      if (seq === logoSeq) {
        logoChoices = r.options;
        autoArt = r.auto || (await siteIconPick(r.options));
      }
    } catch {}
    if (seq === logoSeq) {
      delete logoBox.dataset.loading;
      renderLogoOptions();
      refreshDraft();
    }
  }

  // Waits for a pause in typing: each refresh with a new address fetches a preview.
  let iconTimer;
  iconInput.addEventListener("input", () => {
    clearTimeout(iconTimer);
    iconTimer = setTimeout(() => {
      renderLogoOptions();
      refreshDraft();
    }, 400);
  });
  nameInput.addEventListener("input", () => refreshDraft());
  nameInput.addEventListener("change", loadLogoOptions);

  function renderSwatches(draft) {
    renderColorSwatches(swatches, chosenColor, (color, live) => {
      chosenColor = color;
      if (live) paintCard($("tilePreview"), draftSite());
      else refreshDraft();
    }, cardColors({ ...draft, color: undefined }));
  }

  // ---------- Quick picks for Add site ----------
  // dash: Dashboard Icons name (full color); si: Simple Icons slug (single color).
  const POPULAR = [
    { name: "Netflix", url: "https://www.netflix.com", dash: "netflix" },
    { name: "YouTube", url: "https://www.youtube.com", dash: "youtube" },
    { name: "Disney+", url: "https://www.disneyplus.com", dash: "disney-plus" },
    { name: "Hulu", url: "https://www.hulu.com", dash: "hulu" },
    { name: "HBO Max", url: "https://play.hbomax.com", si: "hbomax", also: ["play.max.com", "max.com", "hbomax.com", "Max"] },
    { name: "Prime Video", url: "https://www.primevideo.com", dash: "prime-video" },
    { name: "Apple TV+", url: "https://tv.apple.com", dash: "apple-tv-plus" },
    { name: "Peacock", url: "https://www.peacocktv.com", dash: "peacock" },
    { name: "Paramount+", url: "https://www.paramountplus.com", si: "paramountplus" },
    { name: "YouTube TV", url: "https://tv.youtube.com", dash: "youtube-tv" },
    { name: "Crunchyroll", url: "https://www.crunchyroll.com", dash: "crunchyroll" },
    { name: "Twitch", url: "https://www.twitch.tv", dash: "twitch" },
    { name: "Kick", url: "https://kick.com", dash: "kick" },
    { name: "Spotify", url: "https://open.spotify.com", dash: "spotify" },
    { name: "YouTube Music", url: "https://music.youtube.com", dash: "youtube-music" },
    { name: "Apple Music", url: "https://music.apple.com", dash: "apple-music" },
    { name: "Tidal", url: "https://listen.tidal.com", dash: "tidal" },
    { name: "SoundCloud", url: "https://soundcloud.com", dash: "soundcloud" },
    { name: "Pocket Casts", url: "https://play.pocketcasts.com", dash: "pocket-casts" },
    { name: "Plex", url: "https://app.plex.tv/desktop", dash: "plex" },
  ];

  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
  const nameKey = (n) => n.toLowerCase().replace(/\+/g, "plus").replace(/[^a-z0-9]/g, "");

  // Hide services already on the page (same address host or same name).
  function renderQuickPicks() {
    const box = $("quickPicks");
    box.replaceChildren();
    const hosts = new Set(sites.map((s) => hostOf(s.url)));
    const names = new Set(sites.map((s) => nameKey(s.name)));
    const taken = (p) => [hostOf(p.url), ...(p.also || [])].some((a) => hosts.has(a) || names.has(nameKey(a))) || names.has(nameKey(p.name));
    const picks = POPULAR.filter((p) => !taken(p));
    $("quickPickBox").hidden = !picks.length;
    for (const p of picks) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "quick-pick";
      b.setAttribute("aria-label", p.name);
      if (p.dash) {
        const img = new Image();
        img.alt = "";
        img.src = `/api/dash/${p.dash}`;
        b.append(img);
      } else {
        b.append(markEl(p.si, "#111"));
      }
      const label = document.createElement("span");
      label.textContent = p.name;
      b.append(label);
      b.onclick = () => {
        box.querySelectorAll(".quick-pick.on").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
        nameInput.value = p.name;
        urlInput.value = p.url;
        chosenLogo = null;
        iconInput.value = "";
        // Same path as typing an address: fills in logo options.
        urlInput.dispatchEvent(new Event("change"));
      };
      box.append(b);
    }
  }

  // Arrows (and mouse wheel) for the Popular row, so it works without swiping.
  const pickRow = $("quickPicks");
  function updateQuickNav() {
    const max = pickRow.scrollWidth - pickRow.clientWidth;
    $("quickPrev").hidden = pickRow.scrollLeft <= 4;
    $("quickNext").hidden = pickRow.scrollLeft >= max - 4;
  }
  const pageBy = (dir) => pickRow.scrollBy({ left: dir * (pickRow.clientWidth - 60), behavior: "smooth" });
  $("quickPrev").onclick = () => pageBy(-1);
  $("quickNext").onclick = () => pageBy(1);
  pickRow.addEventListener("scroll", updateQuickNav, { passive: true });
  pickRow.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      pickRow.scrollBy({ left: e.deltaY });
    }
  }, { passive: false });

  function openSiteDialog(id) {
    editingId = id;
    const site = sites.find((s) => s.id === id);
    $("siteTitle").textContent = site ? "Edit Site" : "Add Site";
    $("deleteBtn").hidden = !site;
    nameInput.value = site ? site.name : "";
    urlInput.value = site ? site.url : "";
    iconInput.value = site && site.icon ? site.icon : "";
    fsInput.checked = site ? asksFullscreen(site) : false;
    fsTouched = !!site && typeof site.fullscreen === "boolean";
    chosenColor = site && site.color ? site.color : null;
    chosenLogo = site && site.logo ? site.logo : null;
    draftId = site ? site.id : null;
    logoChoices = [];
    // Until logo options load, Auto = what the saved tile shows (if it was on Auto).
    autoArt = site && !site.logo && !site.icon ? site.art || null : null;
    refreshDraft();
    loadLogoOptions();
    $("quickPickBox").hidden = !!site;
    if (!site) renderQuickPicks();
    siteDialog.showModal();
    if (!site) {
      pickRow.scrollLeft = 0;
      updateQuickNav();
    }
  }

  // The fullscreen box follows the address's default until it's ticked or unticked.
  const fsInput = $("siteFullscreen");
  let fsTouched = false;
  fsInput.addEventListener("change", () => { fsTouched = true; });
  urlInput.addEventListener("input", () => {
    const url = normalizeUrl(urlInput.value);
    if (!fsTouched && url) fsInput.checked = fullscreenByDefault(url);
  });
  urlInput.addEventListener("change", () => {
    if (!nameInput.value.trim()) {
      const url = normalizeUrl(urlInput.value);
      if (url) {
        const host = hostOf(url).split(".")[0];
        nameInput.value = host.charAt(0).toUpperCase() + host.slice(1);
      }
    }
    // New address: forget the old site's Auto logo until the new one loads.
    autoArt = null;
    refreshDraft();
    loadLogoOptions();
  });


  $("deleteBtn").onclick = async () => {
    siteDialog.close();
    await save(sites.filter((s) => s.id !== editingId));
  };

  siteForm.onsubmit = async (e) => {
    e.preventDefault();
    const url = normalizeUrl(urlInput.value);
    if (!url) return toast("That Address Doesn't Look Right");
    const name = nameInput.value.trim() || new URL(url).hostname;
    // Saved only when it differs from the address's default, so a tile keeps following it.
    const fullscreen = fsInput.checked === fullscreenByDefault(url) ? undefined : fsInput.checked;
    // Auto with no known logo: the site's own icon it found (see siteIconPick).
    const autoIcon = !iconInput.value.trim() && !chosenLogo && autoArt && autoArt.pick;
    const entry = { name, url, icon: normalizeUrl(iconInput.value) || autoIcon || undefined, color: chosenColor || undefined, logo: chosenLogo || undefined, fullscreen };
    const next = editingId
      ? sites.map((s) => (s.id === editingId ? { ...s, ...entry } : s))
      : [...sites, entry];
    siteDialog.close();
    await save(next, editingId);
  };

  // ---------- Tiles an admin sent you ----------
  // Shown on the home screen until Got it: at sign-in, and again whenever Frunk
  // comes back on screen (from an app in another tab, or the car's Back), so a
  // tile sent while you're signed in shows up without signing in again.
  function showShared() {
    if (!shared.length || editing || !$("party").hidden || document.querySelector("dialog[open]")) return;
    $("sharedTitle").textContent = `${nameList([...new Set(shared.map((s) => s.from))])} Shared ${nameList(shared.map((s) => s.name))} With You`;
    $("sharedTiles").replaceChildren(...shared.map((s) => sites.find((x) => x.id === s.tile)).filter(Boolean).map((site) => {
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.append(tileArt(site, paintCard(tile, site), tile));
      tile.append(Object.assign(document.createElement("span"), { className: "name", textContent: site.name }));
      return tile;
    }));
    $("sharedHint").textContent = shared.length > 1
      ? "They're at the End of Your Page. Move or Remove Them Like Any Tile."
      : "It's at the End of Your Page. Move or Remove It Like Any Tile.";
    $("sharedDialog").showModal();
  }
  // Only Got it closes it (not Escape), so it's there next time otherwise.
  $("sharedDialog").addEventListener("cancel", (e) => e.preventDefault());
  $("sharedOk").onclick = () => pressed($("sharedOk"), async () => {
    await api("/api/me/shared/ack", { method: "POST" });
    shared = [];
    $("sharedDialog").close();
    render();
  });
  let checkingShared = false;
  async function checkShared() {
    if (!me.user || checkingShared || document.hidden || editing || !$("party").hidden) return;
    checkingShared = true;
    try {
      const r = await api("/api/me/shared");
      // A tile that arrived after the page loaded: fetch the page's tiles again.
      if (r.shared.some((s) => !sites.some((x) => x.id === s.tile))) sites = await api("/api/sites");
      const changed = r.shared.map((s) => s.tile).join() !== shared.map((s) => s.tile).join();
      shared = r.shared;
      if (changed) render();
      showShared();
    } catch {
      // Offline or signed out meanwhile: try again next time.
    } finally {
      checkingShared = false;
    }
  }
  document.addEventListener("visibilitychange", checkShared);
  addEventListener("pageshow", (e) => e.persisted && checkShared());
  addEventListener("focus", checkShared);
  setInterval(checkShared, 60_000);

  // ---------- Shared with party.js (Watch Party) ----------
  const frunk = (window.frunk = {
    api, toast, titleCase, pressed, paintAvatar, loadQr, copyText, launch, render, openSignIn, personToggle, checkShared,
    isTesla, inFullscreen, params, assetV: ASSET_V,
    party: null, // set by party.js
  });

  // ---------- Boot ----------
  (async () => {
    me = await api("/api/me").catch(() => me);
    renderAccount();
    // New account that hasn't chosen a color yet (Google sign-up skips the form).
    // Not mid-way through approving a car or an invite; it'll ask next visit.
    const busy = location.pathname === "/pair" || /[?&](pair|invite|open|party)=/.test(location.search) || store.sget("frunk-pair");
    if (me.user && me.user.pickColor && !busy) openAvatarPicker(true);
    shared = (me.user && me.user.shared) || [];
    try {
      sites = await api("/api/sites");
      render();
    } catch {
      toast("Couldn't Load Your Sites");
    }
    if (!busy) showShared();
    // Back from the fullscreen trip started by tapping a tile: open that tile.
    const pending = openAfterFullscreen && sites.find((x) => x.id === openAfterFullscreen);
    if (pending) return go(pending.url);
    if (frunk.party) frunk.party.start(me.user);
    const q = new URLSearchParams(location.search);
    if (q.get("signin_error")) {
      history.replaceState(null, "", "/");
      const why = {
        cancelled: "Google Sign-In Was Cancelled.",
        expired: "Google Sign-In Took Too Long, Try Again.",
        not_invited: "That Google Account Hasn't Been Invited to Frunk.",
        unverified: "Your Google Email Isn't Verified.",
        not_setup: "Google Sign-In Isn't Set Up.",
        ...PLEX_ERRORS,
      }[q.get("signin_error")] || "Google Sign-In Failed, Try Again.";
      openSignIn(why, store.sget("frunk-pair") ? "Sign In on This Phone to Approve Your Car." : "", /^plex_/.test(q.get("signin_error")) ? "plex" : "google");
    } else if (location.pathname === "/pair" || q.get("pair") || store.sget("frunk-pair")) {
      // "?" = no code yet: ask for it once signed in (typed-in fallback for no camera).
      const code = q.get("pair") || store.sget("frunk-pair") || "?";
      history.replaceState(null, "", "/");
      if (me.user) {
        store.sdel("frunk-pair");
        if (code === "?") openEnterCode();
        else openApprove(code);
      } else {
        // Remember the code through sign-in (password or the Google round trip).
        store.sset("frunk-pair", code);
        openSignIn("", "Sign In on This Phone to Approve Your Car.");
      }
    } else if (q.get("invite")) {
      const token = q.get("invite");
      history.replaceState(null, "", "/");
      if (me.user) toast("You're Already Signed In.");
      else openInvite(token);
    }
  })();
})();

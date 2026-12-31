"use strict";

// Mocked tests run in a Node vm sandbox mirroring QuickJS (no FormData, Blob, btoa, TextEncoder, URL, setTimeout, crypto).
// Live Android/Desktop Phoenix uploads still need to be tested in the client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const PLUGIN_PATH = path.join(__dirname, "expression-cloner.js");
const PLUGIN_SOURCE = fs.readFileSync(PLUGIN_PATH, "utf8");

// --- Sample Binary Fixtures ---

function makeGifBytes(variant = "GIF89a", extra = [0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x3B]) {
  return new Uint8Array([...Buffer.from(variant, "ascii"), ...extra]);
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4); // CRC not inspected by magic-byte checker
  return Buffer.concat([len, typeBytes, Buffer.from(data), crc]);
}

function makePngBytes({ animated = false, padBytes = 0 } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdr = pngChunk("IHDR", Buffer.alloc(13));
  const actl = animated ? pngChunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])) : Buffer.alloc(0);
  const idat = pngChunk("IDAT", Buffer.alloc(padBytes));
  const iend = pngChunk("IEND", Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([sig, ihdr, actl, idat, iend]));
}

function makeWebpBytes({ animated = false } = {}) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = animated ? 0x02 : 0x00;
  return new Uint8Array(buf);
}

function makeResponse(status, body, contentType) {
  const bytes =
    body instanceof Uint8Array
      ? body
      : typeof body === "string"
      ? new Uint8Array(Buffer.from(body, "utf8"))
      : new Uint8Array(Buffer.from(JSON.stringify(body), "utf8"));
  return {
    status,
    ok: status >= 200 && status < 300,
    text: () => Buffer.from(bytes).toString("utf8"),
    json: () => JSON.parse(Buffer.from(bytes).toString("utf8")),
    bytes: () => new Uint8Array(bytes),
    headers: contentType ? { "content-type": contentType } : {},
  };
}

function parseMultipart(body, contentType) {
  const match = /boundary=(.+)$/.exec(contentType);
  assert.ok(match, "Content-Type must include boundary");
  const boundary = Buffer.from("--" + match[1], "ascii");
  const raw = Buffer.from(body);
  const parts = [];
  let pos = raw.indexOf(boundary);
  assert.notEqual(pos, -1, "start boundary missing");
  while (pos !== -1) {
    pos += boundary.length;
    if (raw.slice(pos, pos + 2).toString("ascii") === "--") break;
    if (raw.slice(pos, pos + 2).toString("ascii") === "\r\n") pos += 2;
    const next = raw.indexOf(boundary, pos);
    assert.notEqual(next, -1, "closing boundary missing");
    // Strip trailing CRLF before next boundary
    const chunk = raw.slice(pos, next - 2);
    const headerEnd = chunk.indexOf(Buffer.from("\r\n\r\n", "ascii"));
    assert.notEqual(headerEnd, -1, "part header separator missing");
    const headerText = chunk.slice(0, headerEnd).toString("utf8");
    const payload = new Uint8Array(chunk.slice(headerEnd + 4));
    const nameMatch = /name="([^"]+)"/.exec(headerText);
    const fileMatch = /filename="([^"]+)"/.exec(headerText);
    const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
    parts.push({
      name: nameMatch ? nameMatch[1] : null,
      filename: fileMatch ? fileMatch[1] : null,
      contentType: ctMatch ? ctMatch[1].trim() : null,
      payload,
      text: Buffer.from(payload).toString("utf8"),
    });
    pos = next;
  }
  return parts;
}

/**
 * Loads expression-cloner.js into a QuickJS-like VM sandbox matching Sunbird's
 * `Function("phoenix", source)` wrapper and lockdown semantics.
 */
function createHarness(opts = {}) {
  const platform = opts.platform || "android";
  const rec = {
    actions: [],
    toasts: [],
    notifications: [],
    logs: [],
    unloads: [],
    storage: new Map(Object.entries(opts.storage || {})),
    settingSpecs: {},
    settingValues: {},
    chooseCalls: [],
    panelCalls: [],
    sheetCalls: [],
    eventHandlers: [],
    fetchCalls: [],
    discordCalls: [],
    removedCount: 0,
  };

  let chooseIndex = 0;
  const chooseHandler = opts.choose || (async () => {
    const q = opts.chooseQueue || [];
    return chooseIndex < q.length ? q[chooseIndex++] : -1;
  });

  const fetchHandler = opts.fetch || (async () => makeResponse(404, "not mocked"));
  const discordGetHandler = opts.discordGet || (async () => makeResponse(404, { message: "not mocked" }));
  const discordPostHandler = opts.discordPost || (async () => makeResponse(201, { id: "9999" }));

  const remover = (list, item) => () => {
    const i = list.indexOf(item);
    if (i >= 0) {
      list.splice(i, 1);
      rec.removedCount++;
    }
  };

  const phoenix = {
    platform,
    gateway: {},
    settings: {
      define(schema) {
        rec.settingSpecs = schema;
        for (const [k, v] of Object.entries(schema)) {
          rec.settingValues[k] = opts.settings && k in opts.settings ? opts.settings[k] : v.default;
        }
        return new Proxy(
          {},
          {
            get: (_, k) => rec.settingValues[k],
            set: (_, k, v) => {
              rec.settingValues[k] = v;
              return true;
            },
          }
        );
      },
      requestRestart() {},
      cancelRestart() {},
    },
    storage: {
      get: (k) => (rec.storage.has(k) ? JSON.parse(rec.storage.get(k)) : undefined),
      set: (k, v) => rec.storage.set(k, JSON.stringify(v)),
      delete: (k) => rec.storage.delete(k),
      keys: () => [...rec.storage.keys()],
    },
    log: {
      debug: (...a) => rec.logs.push(["debug", a.join(" ")]),
      info: (...a) => rec.logs.push(["info", a.join(" ")]),
      warn: (...a) => rec.logs.push(["warn", a.join(" ")]),
      error: (...a) => rec.logs.push(["error", a.join(" ")]),
    },
    ui: {
      addMessageAction(options) {
        rec.actions.push(options);
        return remover(rec.actions, options);
      },
      toast(text) {
        rec.toasts.push(text);
      },
      notify(options) {
        rec.notifications.push(options);
        return () => {};
      },
      async choose(options) {
        rec.chooseCalls.push(options);
        return chooseHandler(options, rec.chooseCalls.length - 1);
      },
      showFloatingPanel:
        opts.showFloatingPanel !== undefined
          ? opts.showFloatingPanel
          : function (options) {
              rec.panelCalls.push(options);
              if (platform === "android" || platform === "ios") {
                return {
                  id: 0,
                  update: () => false,
                  setHeader: () => false,
                  move: () => false,
                  minimize: () => false,
                  close: () => false,
                };
              }
              let open = true;
              const handle = {
                id: rec.panelCalls.length,
                update: () => open,
                setHeader: () => open,
                move: () => open,
                minimize: () => open,
                close: () => {
                  const was = open;
                  open = false;
                  return was;
                },
              };
              if (opts.onPanelOpen) {
                opts.onPanelOpen(options, handle);
              }
              return handle;
            },
      onEvent:
        opts.onEvent !== undefined
          ? opts.onEvent
          : function (event, handler, options) {
              const entry = { event, handler, options };
              rec.eventHandlers.push(entry);
              return remover(rec.eventHandlers, entry);
            },
      openSheet:
        opts.openSheet !== undefined
          ? opts.openSheet
          : opts.onSheetOpen
          ? function (view, options) {
              const sheet = {
                tree: view,
                options,
                updates: [],
                closed: false,
              };
              rec.sheetCalls.push(sheet);
              const handle = () => {
                if (sheet.closed) return;
                sheet.closed = true;
                rec.removedCount++;
              };
              handle.update = (nextTree) => {
                sheet.tree = nextTree;
                sheet.updates.push(nextTree);
              };
              opts.onSheetOpen(sheet, handle);
              return handle;
            }
          : undefined,
      openPage() {
        throw new Error("openPage should not be called directly");
      },
    },
    discord: {
      async get(urlPath, init) {
        rec.discordCalls.push({ method: "GET", path: urlPath, init });
        return discordGetHandler(urlPath, init);
      },
      async post(urlPath, body, init) {
        rec.discordCalls.push({ method: "POST", path: urlPath, body, init });
        return discordPostHandler(urlPath, body, init);
      },
    },
    fetch: async (url, init) => {
      rec.fetchCalls.push({ url, init });
      return fetchHandler(url, init);
    },
    randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)),
    sleep: async () => {},
    onUnload: (fn) => rec.unloads.push(fn),
  };

  // Deliberately omit web globals that QuickJS does not ship.
  const sandbox = {
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Error,
    TypeError,
    RangeError,
    Promise,
    Uint8Array,
    ArrayBuffer,
    DataView,
    BigInt: opts.disableBigInt ? undefined : BigInt,
    decodeURIComponent,
    encodeURIComponent,
    Function,
  };
  const ctx = vm.createContext(sandbox);
  const runner = vm.runInContext("(function (phoenix) {\n" + PLUGIN_SOURCE + "\n})", ctx, {
    filename: "expression-cloner.js",
  });
  runner(phoenix);

  return {
    rec,
    phoenix,
    getAction(label) {
      const a = rec.actions.find((x) => x.label === label);
      assert.ok(a, `expected action "${label}" to be registered`);
      return a;
    },
    emitViewEvent(event, ev) {
      for (const entry of [...rec.eventHandlers]) {
        if (entry.event === event) entry.handler(ev);
      }
    },
    async waitForIdle() {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

// --- Tests ---

test("header banner declares exact minimal Sunbird metadata and permissions", () => {
  const lines = PLUGIN_SOURCE.split(/\r?\n/);
  const commentBlock = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.trim().startsWith("//")) commentBlock.push(line.trim());
    else break;
  }
  const tags = {};
  for (const line of commentBlock) {
    const m = /^\/\/\s*@([\w-]+)\s*(.*)$/.exec(line);
    if (m) tags[m[1]] = m[2].trim();
  }
  assert.ok(tags.description && tags.description.length > 10);
  assert.match(tags.version, /^\d+\.\d+\.\d+$/);
  assert.ok(tags.author);
  assert.equal(tags.permissions, "discord http hooks");
});

test("registers Android-compatible message actions with sync visible() and required onPress()", () => {
  const h = createHarness({ platform: "android" });
  assert.equal(h.rec.actions.length, 2);

  const emojiAct = h.getAction("Clone Emoji");
  const stickerAct = h.getAction("Clone Sticker");

  assert.equal(typeof emojiAct.onPress, "function");
  assert.equal(typeof stickerAct.onPress, "function");
  assert.equal(typeof emojiAct.visible, "function");
  assert.equal(typeof stickerAct.visible, "function");

  // Plain text message -> both hidden
  const plainMsg = { id: "1", channel_id: "2", content: "hello world", attachments: [], embeds: [], components: [] };
  assert.strictEqual(emojiAct.visible({ channelId: "2", messageId: "1", currentUserId: "3", message: plainMsg }), false);
  assert.strictEqual(stickerAct.visible({ channelId: "2", messageId: "1", currentUserId: "3", message: plainMsg }), false);

  // Unload cleans up both registered actions
  for (const fn of h.rec.unloads) fn();
  assert.equal(h.rec.actions.length, 0);
});

test("visible() detects custom emojis in content, ~suffix, CDN URLs, reactions, and forwards", () => {
  const h = createHarness({ platform: "android" });
  const emojiAct = h.getAction("Clone Emoji");

  const cases = [
    { content: "hey <:wave:123456789012345678>" },
    { content: "yay <a:party_cat~1:987654321098765432>" },
    { content: "link https://cdn.discordapp.com/emojis/111222333444555666.gif?size=48&name=spin&animated=true" },
    { content: "", reactions: [{ count: 1, count_details: { normal: 1, burst: 0 }, me: false, me_burst: false, burst_colors: [], emoji: { id: "555", name: "pog" } }] },
    { content: "", message_snapshots: [{ message: { content: "<:fwd:777888999000111222>", timestamp: "", edited_timestamp: null, mentions: [], mention_roles: [], attachments: [], embeds: [], type: 0, flags: 0 } }] },
  ];

  for (const msg of cases) {
    const shown = emojiAct.visible({ channelId: "1", messageId: "1", currentUserId: "1", message: msg });
    assert.strictEqual(shown, true, `expected visible=true for ${JSON.stringify(msg)}`);
  }

  // Invalid emoji names / unicode-only reactions stay hidden
  const negative = [
    { content: "<:x:123> <@123456> <#999>" },
    { content: "just 😀 unicode", reactions: [{ emoji: { id: null, name: "🔥" } }] },
    { content: "no message" },
  ];
  for (const msg of negative) {
    assert.strictEqual(emojiAct.visible({ channelId: "1", messageId: "1", currentUserId: "1", message: msg }), false);
  }
  assert.strictEqual(emojiAct.visible({ channelId: "1", messageId: "1", currentUserId: "1", message: undefined }), false);
});

test("visible() detects PNG/APNG/GIF stickers (including forwards) and excludes Lottie", () => {
  const h = createHarness({ platform: "android" });
  const stickerAct = h.getAction("Clone Sticker");

  for (const fmt of [1, 2, 4]) {
    assert.strictEqual(
      stickerAct.visible({ message: { sticker_items: [{ id: "100", name: "ok", format_type: fmt }] } }),
      true,
      `format_type ${fmt} should be cloneable`
    );
  }
  // Lottie (3) excluded
  assert.strictEqual(
    stickerAct.visible({ message: { sticker_items: [{ id: "200", name: "lottie", format_type: 3 }] } }),
    false
  );
  // Forwarded APNG sticker included
  assert.strictEqual(
    stickerAct.visible({
      message: {
        content: "",
        message_snapshots: [{ message: { sticker_items: [{ id: "300", name: "fwd", format_type: 2 }] } }],
      },
    }),
    true
  );
});

test("clones animated emoji on Android preserving exact GIF bytes, checking 64-bit permissions and slots", async () => {
  const originalGif = makeGifBytes("GIF89a", [0x10, 0x20, 0x30, 0x40, 0xFF, 0x00, 0xAA, 0x55, 0x3B]);
  const h = createHarness({
    platform: "android",
    storage: { lastGuildId: "200" },
    chooseQueue: [
      0, // guild picker -> Guild B (id 200 sorted first because lastGuildId)
      0, // name confirmation -> Clone as :party_cat_2: (auto-deduped!)
    ],
    fetch: async (url) => {
      assert.equal(url, "https://cdn.discordapp.com/emojis/42.gif?quality=lossless");
      return makeResponse(200, originalGif, "image/gif");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") {
        return makeResponse(200, [
          { id: "100", name: "Denied Server", owner: false, permissions: "2048" }, // SEND_MESSAGES only
          { id: "200", name: "CreateExpr Server", owner: false, permissions: String(1n << 43n) }, // >32-bit!
          { id: "300", name: "Owner Server", owner: true, permissions: "0" },
        ]);
      }
      if (urlPath === "/guilds/200") {
        return makeResponse(200, {
          id: "200",
          name: "CreateExpr Server",
          premium_tier: 0,
          features: [],
          emojis: [
            { id: "1", name: "party_cat", animated: true, managed: false },
            { id: "2", name: "sub_only", animated: true, managed: true }, // managed does not consume normal slots
          ],
          stickers: [],
        });
      }
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h.getAction("Clone Emoji").onPress({
    channelId: "1",
    messageId: "1",
    currentUserId: "99",
    message: { content: "<a:party_cat:42>" },
  });
  await h.waitForIdle();

  // Guild picker excluded Denied Server (bit 11 only) and sorted lastGuildId first.
  const guildPicker = h.rec.chooseCalls[0];
  assert.equal(guildPicker.options.length, 2);
  assert.equal(guildPicker.options[0].label, "★ CreateExpr Server");
  assert.equal(guildPicker.options[1].label, "Owner Server");

  // Confirmation showed animated format, exact bytes, slot usage (1/50, managed excluded), and deduped name.
  const confirm = h.rec.chooseCalls[1];
  assert.match(confirm.message, /1\/50 animated \(49 free\)/);
  assert.match(confirm.message, /Animated GIF/);
  assert.match(confirm.options[0].label, /:party_cat_2:/);

  // POST payload carries exact unmodified GIF bytes in data URI.
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.ok(post);
  assert.equal(post.path, "/guilds/200/emojis");
  assert.equal(post.body.name, "party_cat_2");
  const expectedUri = "data:image/gif;base64," + Buffer.from(originalGif).toString("base64");
  assert.equal(post.body.image, expectedUri);
  assert.match(h.rec.notifications[0].title, /Emoji Cloned/);
});

test("BigInt-absent fallback still accurately checks bit 43 (CREATE_GUILD_EXPRESSIONS)", async () => {
  const gif = makeGifBytes();
  const h = createHarness({
    platform: "android",
    disableBigInt: true,
    chooseQueue: [0, 0],
    fetch: async () => makeResponse(200, gif, "image/gif"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") {
        return makeResponse(200, [
          { id: "10", name: "No Perm", owner: false, permissions: String((1n << 11n) | (1n << 20n)) },
          { id: "20", name: "Combined Bit 43", owner: false, permissions: String((1n << 43n) | (1n << 11n) | 7n) },
        ]);
      }
      if (urlPath === "/guilds/20") {
        return makeResponse(200, { id: "20", name: "Combined Bit 43", premium_tier: 0, features: [], emojis: [], stickers: [] });
      }
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<a:spin:77>" } });
  await h.waitForIdle();

  assert.equal(h.rec.chooseCalls[0].options.length, 1);
  assert.equal(h.rec.chooseCalls[0].options[0].label, "Combined Bit 43");
});

test("handles full server slot check and lets user re-pick another server", async () => {
  const png = makePngBytes({ animated: false });
  const h = createHarness({
    platform: "android",
    chooseQueue: [
      0, // pick Full Guild
      0, // "Pick another server"
      1, // pick Open Guild
      0, // confirm clone
    ],
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") {
        return makeResponse(200, [
          { id: "1", name: "Alpha Full", owner: true, permissions: "0" },
          { id: "2", name: "Beta Open", owner: true, permissions: "0" },
        ]);
      }
      if (urlPath === "/guilds/1") {
        // 50 static emojis = full at tier 0 (even though animated is 0/50!)
        return makeResponse(200, {
          id: "1",
          name: "Alpha Full",
          premium_tier: 0,
          features: [],
          emojis: Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: "e" + i, animated: false })),
          stickers: [],
        });
      }
      if (urlPath === "/guilds/2") {
        return makeResponse(200, {
          id: "2",
          name: "Beta Open",
          premium_tier: 1,
          features: ["MORE_EMOJI"],
          emojis: Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: "e" + i, animated: false })),
          stickers: [],
        });
      }
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<:ok:900>" } });
  await h.waitForIdle();

  // Retry sheet warned that Alpha Full has 0 free static emoji slots.
  assert.equal(h.rec.chooseCalls[1].title, "Server Is Full");
  assert.match(h.rec.chooseCalls[1].message, /0 free static emoji slots \(50\/50\)/);
  // Second server picker shows cached (FULL) badge on Alpha Full!
  assert.match(h.rec.chooseCalls[2].options[0].label, /\(FULL\)/);
  // MORE_EMOJI raised Beta Open limit from 100 to 200 -> 150 free!
  assert.match(h.rec.chooseCalls[3].message, /50\/200 static \(150 free\)/);
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.path, "/guilds/2/emojis");
});

test("clones APNG sticker preserving exact original bytes in hand-built multipart/form-data", async () => {
  const originalApng = makePngBytes({ animated: true, padBytes: 64 });
  let capturedPost = null;

  const h = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      // Must request raw cdn.discordapp.com file with NO resize query params!
      assert.equal(url, "https://cdn.discordapp.com/stickers/555666.png");
      return makeResponse(200, originalApng, "image/png");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/555666") {
        return makeResponse(200, {
          id: "555666",
          name: "Café Wave",
          description: "Animated waving café",
          tags: "wave",
          format_type: 2, // APNG
          type: 2,
        });
      }
      if (urlPath === "/users/@me/guilds") {
        return makeResponse(200, [{ id: "77", name: "Sticker Home", owner: true, permissions: "0" }]);
      }
      if (urlPath === "/guilds/77") {
        return makeResponse(200, { id: "77", name: "Sticker Home", premium_tier: 3, features: ["MORE_STICKERS"], emojis: [], stickers: [] });
      }
      throw new Error("unexpected GET " + urlPath);
    },
    discordPost: async (urlPath, body, init) => {
      capturedPost = { urlPath, body, init };
      return makeResponse(201, { id: "999" });
    },
  });

  h.getAction("Clone Sticker").onPress({
    message: { sticker_items: [{ id: "555666", name: "Cafe Wave", format_type: 2 }] },
  });
  await h.waitForIdle();

  // Confirmation shows APNG and tier 3 MORE_STICKERS limit (120)
  assert.match(h.rec.chooseCalls[1].message, /Animated APNG/);
  assert.match(h.rec.chooseCalls[1].message, /0\/120 \(120 free\)/);

  assert.ok(capturedPost);
  assert.equal(capturedPost.urlPath, "/guilds/77/stickers");
  assert.ok(capturedPost.body instanceof Uint8Array);
  const parts = parseMultipart(capturedPost.body, capturedPost.init.headers["Content-Type"]);
  const byName = Object.fromEntries(parts.map((p) => [p.name, p]));
  assert.equal(byName.name.text, "Café Wave");
  assert.equal(byName.description.text, "Animated waving café");
  assert.equal(byName.tags.text, "wave");
  assert.equal(byName.file.filename, "sticker.png");
  assert.equal(byName.file.contentType, "image/png");
  assert.deepEqual(byName.file.payload, originalApng);
});

test("sticker fallback tags used when metadata endpoint fails and GIF fallback resizes cleanly", async () => {
  const oversizedGif = makeGifBytes("GIF89a", new Array(520 * 1024).fill(0x2A));
  const smallGif = makeGifBytes("GIF89a", [0x01, 0x02, 0x03, 0x3B]);
  const requestedUrls = [];
  let capturedPost = null;

  const h = createHarness({
    platform: "android",
    settings: { defaultStickerTags: "smile" },
    chooseQueue: [0, 0],
    fetch: async (url) => {
      requestedUrls.push(url);
      if (url === "https://cdn.discordapp.com/stickers/888.gif") return makeResponse(200, oversizedGif, "image/gif");
      if (url.includes("media.discordapp.net/stickers/888.gif?size=320")) return makeResponse(200, smallGif, "image/gif");
      return makeResponse(404, "missing");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/888") return makeResponse(403, { message: "forbidden" });
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [] });
      if (urlPath === "/guilds/1/emojis") return makeResponse(200, []);
      if (urlPath === "/guilds/1/stickers") return makeResponse(200, []);
      throw new Error("unexpected GET " + urlPath);
    },
    discordPost: async (urlPath, body, init) => {
      capturedPost = { urlPath, body, init };
      return makeResponse(201, { id: "123" });
    },
  });

  h.getAction("Clone Sticker").onPress({
    message: { sticker_items: [{ id: "888", name: "BigGif", format_type: 4 }] },
  });
  await h.waitForIdle();

  assert.equal(requestedUrls[0], "https://cdn.discordapp.com/stickers/888.gif");
  assert.match(requestedUrls[1], /media\.discordapp\.net\/stickers\/888\.gif\?size=320&lossless=true&animated=true/);
  assert.match(h.rec.chooseCalls[1].message, /Resized from/);
  const parts = parseMultipart(capturedPost.body, capturedPost.init.headers["Content-Type"]);
  const byName = Object.fromEntries(parts.map((p) => [p.name, p]));
  assert.equal(byName.tags.text, "smile");
  assert.equal(byName.file.filename, "sticker.gif");
  assert.equal(byName.file.contentType, "image/gif");
  assert.deepEqual(byName.file.payload, smallGif);
});

test("desktop uses showFloatingPanel with editable field and handles onClose without stuck busy guard", async () => {
  const png = makePngBytes({ animated: false });
  let firstPanelOptions = null;

  const h = createHarness({
    platform: "linux",
    chooseQueue: [0, 0],
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "DeskGuild", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "DeskGuild", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    onPanelOpen(options) {
      if (!firstPanelOptions) {
        firstPanelOptions = options;
        // Simulate user closing the panel with X button on first try.
        setImmediate(() => options.onClose());
      } else {
        // Second try: edit field and click Clone.
        const field = options.sections.find((s) => s.type === "field");
        const buttons = options.sections[options.sections.length - 1].buttons;
        setImmediate(() => {
          field.onInput("renamed_ok");
          buttons.find((b) => b.label === "Clone").onPress();
        });
      }
    },
  });

  // First run: user closes panel via X.
  h.getAction("Clone Emoji").onPress({ message: { content: "<:orig:12345>" } });
  await h.waitForIdle();
  assert.equal(h.rec.discordCalls.filter((c) => c.method === "POST").length, 0);

  // Second run must NOT be stuck on isBusy!
  h.getAction("Clone Emoji").onPress({ message: { content: "<:orig:12345>" } });
  await h.waitForIdle();
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.ok(post);
  assert.equal(post.body.name, "renamed_ok");
});

test("maps Discord API error codes (30008, 30018, 30039, 50045, 403, 429) clearly", async () => {
  const png = makePngBytes();
  const cases = [
    [400, { code: 30008 }, /static emoji slots/i],
    [400, { code: 30018 }, /animated emoji slots/i],
    [400, { code: 30039 }, /sticker slots/i],
    [400, { code: 50045 }, /256 KiB/i],
    [403, { code: 50013 }, /Missing Create\/Manage Expressions/i],
    [429, { retry_after: 12.2 }, /13s/i],
  ];

  for (const [status, body, expected] of cases) {
    const h = createHarness({
      platform: "android",
      chooseQueue: [0, 0],
      fetch: async () => makeResponse(200, png, "image/png"),
      discordGet: async (urlPath) => {
        if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
        if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
        throw new Error("unexpected GET " + urlPath);
      },
      discordPost: async () => makeResponse(status, body),
    });

    h.getAction("Clone Emoji").onPress({ message: { content: "<:errtest:99>" } });
    await h.waitForIdle();

    const errNotif = h.rec.notifications.find((n) => /Failed/.test(n.title));
    assert.ok(errNotif, `expected error notification for ${status} ${JSON.stringify(body)}`);
    assert.match(errNotif.body, expected);
  }
});

test("blocks concurrent clone attempts with busy guard and handles NoSession errors", async () => {
  let releaseFetch;
  let fetchCount = 0;
  const h = createHarness({
    platform: "android",
    fetch: () => {
      fetchCount++;
      if (fetchCount === 1) {
        return new Promise((resolve) => {
          releaseFetch = () => resolve(makeResponse(500, "boom"));
        });
      }
      return Promise.resolve(makeResponse(500, "boom"));
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<:one:1>" } });
  h.getAction("Clone Emoji").onPress({ message: { content: "<:two:2>" } });
  assert.ok(h.rec.toasts.some((t) => /Already cloning/i.test(t)));

  // Wait one microtask so `await pickEmojiFromMessage()` advances into `phoenix.fetch`.
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof releaseFetch, "function");
  releaseFetch();
  await h.waitForIdle();
  assert.ok(h.rec.notifications.some((n) => /Failed/.test(n.title)));

  // NoSession check
  const h2 = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, makePngBytes(), "image/png"),
    discordGet: async () => {
      throw new Error("Phoenix has not made an API request as this account yet, so there is no session");
    },
  });
  h2.getAction("Clone Emoji").onPress({ message: { content: "<:nosess:3>" } });
  await h2.waitForIdle();
  assert.ok(h2.rec.notifications.some((n) => /no session/i.test(n.body)));
});

test("warns if APNG fallback returns static PNG, rejects WebP emoji, and steps down oversized GIF emoji", async () => {
  // 1. APNG original too large -> media.discordapp.net returns static PNG -> warns user
  const bigApng = makePngBytes({ animated: true, padBytes: 520 * 1024 });
  const staticPng = makePngBytes({ animated: false, padBytes: 12 });
  const h1 = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      if (url === "https://cdn.discordapp.com/stickers/11.png") return makeResponse(200, bigApng, "image/png");
      return makeResponse(200, staticPng, "image/png");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/11") return makeResponse(200, { id: "11", name: "BigApng", format_type: 2, description: "", tags: "cat" });
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h1.getAction("Clone Sticker").onPress({ message: { sticker_items: [{ id: "11", name: "BigApng", format_type: 2 }] } });
  await h1.waitForIdle();
  assert.match(h1.rec.chooseCalls[1].message, /static PNG when resizing/i);

  // 2. WebP emoji is rejected with a clear error message
  const webp = makeWebpBytes({ animated: true });
  const h2 = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, webp, "image/webp"),
  });
  h2.getAction("Clone Emoji").onPress({ message: { content: "<:wp:22>" } });
  await h2.waitForIdle();
  assert.match(h2.rec.notifications[0].body, /Unsupported emoji format: image\/webp/i);

  // 3. Oversized GIF emoji steps down to smaller GIF size preserving animation
  const bigGif = makeGifBytes("GIF89a", new Array(270 * 1024).fill(0));
  const smallGif = makeGifBytes("GIF89a", [1, 2, 3, 0x3B]);
  const urls = [];
  const h3 = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      urls.push(url);
      if (url === "https://cdn.discordapp.com/emojis/33.gif?quality=lossless") return makeResponse(200, bigGif, "image/gif");
      return makeResponse(200, smallGif, "image/gif");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h3.getAction("Clone Emoji").onPress({ message: { content: "<a:biggif:33>" } });
  await h3.waitForIdle();
  assert.equal(urls[0], "https://cdn.discordapp.com/emojis/33.gif?quality=lossless");
  assert.equal(urls[1], "https://cdn.discordapp.com/emojis/33.gif?size=128&quality=lossless");
  assert.match(h3.rec.chooseCalls[1].message, /Resized from/i);
  const post = h3.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.body.image, "data:image/gif;base64," + Buffer.from(smallGif).toString("base64"));
});

test("desktop falls back to choose() when showFloatingPanel throws, and onUnload closes active panel", async () => {
  const png = makePngBytes();
  const h = createHarness({
    platform: "windows",
    chooseQueue: [0, 0],
    showFloatingPanel: () => { throw new Error("panel unavailable"); },
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "WinG", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "WinG", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h.getAction("Clone Emoji").onPress({ message: { content: "<:fb:44>" } });
  await h.waitForIdle();
  assert.equal(h.rec.discordCalls.filter((c) => c.method === "POST").length, 1);

  // Unload closes open desktop panel
  let closed = false;
  const h2 = createHarness({
    platform: "macos",
    chooseQueue: [0],
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "MacG", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "MacG", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    onPanelOpen(_opts, handle) {
      const origClose = handle.close;
      handle.close = () => { closed = true; return origClose(); };
    },
  });
  h2.getAction("Clone Emoji").onPress({ message: { content: "<:mac:55>" } });
  await h2.waitForIdle();
  for (const fn of h2.rec.unloads) fn();
  assert.strictEqual(closed, true);
});

test("detects and clones emoji and sticker CDN links from content, markdown, embeds, and proxy URLs", async () => {
  const h = createHarness({ platform: "android" });
  const emojiAct = h.getAction("Clone Emoji");
  const stickerAct = h.getAction("Clone Sticker");

  // Sticker CDN links (bare, media proxy, markdown, angle brackets, images-ext proxy, embed-only)
  const stickerMsgs = [
    { content: "https://cdn.discordapp.com/stickers/123456789012345678.png?size=160&name=cat" },
    { content: "https://media.discordapp.net/stickers/123456789012345678.gif?size=160" },
    { content: "[hi sticker](https://cdn.discordapp.com/stickers/123456789012345678.webp?size=160)" },
    { content: "<https://media.discordapp.net/stickers/123456789012345678.png.>" },
    { content: "https://images-ext-1.discordapp.net/external/abc123/https/media.discordapp.net/stickers/123456789012345678.png?size=160" },
    { content: "", embeds: [{ type: "image", thumbnail: { url: "https://media.discordapp.net/stickers/123456789012345678.png?size=160" } }] },
    { content: "", embeds: [{ title: "My Sticker", image: { proxy_url: "https://cdn.discordapp.com/stickers/123456789012345678.gif" } }] },
    { content: "", message_snapshots: [{ message: { content: "https://media.discordapp.net/stickers/123456789012345678.png" } }] },
  ];
  for (const msg of stickerMsgs) {
    assert.strictEqual(stickerAct.visible({ message: msg }), true, `sticker visible=true for ${JSON.stringify(msg)}`);
    assert.strictEqual(emojiAct.visible({ message: msg }), false, `emoji visible=false for sticker link ${JSON.stringify(msg)}`);
  }

  // Emoji CDN links (embed-only, markdown label, images-ext proxy, cdn.discord.com)
  const emojiMsgs = [
    { content: "[:spin_cat:](https://cdn.discordapp.com/emojis/987654321098765432.webp?size=48&lossless=true)" },
    { content: "https://images-ext-2.discordapp.net/external/xyz/https/cdn.discordapp.com/emojis/987654321098765432.gif?size=48" },
    { content: "https://cdn.discord.com/emojis/987654321098765432.png?size=64" },
    { content: "", embeds: [{ image: { url: "https://media.discordapp.net/emojis/987654321098765432.webp?size=48&animated=1" } }] },
  ];
  for (const msg of emojiMsgs) {
    assert.strictEqual(emojiAct.visible({ message: msg }), true, `emoji visible=true for ${JSON.stringify(msg)}`);
    assert.strictEqual(stickerAct.visible({ message: msg }), false, `sticker visible=false for emoji link ${JSON.stringify(msg)}`);
  }

  // Lottie .json link must remain excluded
  assert.strictEqual(
    stickerAct.visible({ message: { content: "https://cdn.discordapp.com/stickers/123456789012345678.json" } }),
    false
  );
});

test("ambiguous .webp emoji link probes .gif first and preserves animation when animated", async () => {
  const gif = makeGifBytes("GIF89a", [1, 2, 3, 4, 0x3B]);
  const urls = [];
  const h = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      urls.push(url);
      if (url.endsWith(".gif?quality=lossless")) return makeResponse(200, gif, "image/gif");
      return makeResponse(404, "missing");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h.getAction("Clone Emoji").onPress({
    message: { content: "[:bongo_cat:](https://cdn.discordapp.com/emojis/123456789012345678.webp?size=48&lossless=true)" },
  });
  await h.waitForIdle();

  assert.equal(urls[0], "https://cdn.discordapp.com/emojis/123456789012345678.gif?quality=lossless");
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.body.name, "bongo_cat");
  assert.equal(post.body.image, "data:image/gif;base64," + Buffer.from(gif).toString("base64"));
});

test("ambiguous .webp static emoji falls back to .png when .gif returns 415", async () => {
  const png = makePngBytes({ animated: false });
  const urls = [];
  const h = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      urls.push(url);
      if (url.includes(".gif")) return makeResponse(415, "unsupported");
      return makeResponse(200, png, "image/png");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h.getAction("Clone Emoji").onPress({
    message: { content: "https://cdn.discordapp.com/emojis/123456789012345678.webp?size=48&name=still_cat" },
  });
  await h.waitForIdle();

  assert.equal(urls[0], "https://cdn.discordapp.com/emojis/123456789012345678.gif?quality=lossless");
  assert.equal(urls[1], "https://cdn.discordapp.com/emojis/123456789012345678.png?quality=lossless");
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.body.name, "still_cat");
  assert.equal(post.body.image, "data:image/png;base64," + Buffer.from(png).toString("base64"));
});

test("clones sticker from CDN markdown link with fallback extension and rejects Lottie metadata", async () => {
  const gif = makeGifBytes("GIF89a", [0x01, 0x02, 0x03, 0x3B]);
  let posted = null;

  // 1. .webp sticker link whose metadata returns 403 and .png returns 404 -> falls back to .gif
  const h1 = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      if (url.includes(".gif")) return makeResponse(200, gif, "image/gif");
      return makeResponse(404, "not png");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/777777777777777777") return makeResponse(403, { message: "forbidden" });
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    discordPost: async (urlPath, body, init) => {
      posted = { urlPath, body, init };
      return makeResponse(201, { id: "501" });
    },
  });

  h1.getAction("Clone Sticker").onPress({
    message: { content: "[Party Sticker](https://media.discordapp.net/stickers/777777777777777777.webp?size=160)" },
  });
  await h1.waitForIdle();

  assert.ok(posted);
  const parts = parseMultipart(posted.body, posted.init.headers["Content-Type"]);
  const byName = Object.fromEntries(parts.map((p) => [p.name, p]));
  assert.equal(byName.name.text, "Party Sticker");
  assert.equal(byName.file.filename, "sticker.gif");
  assert.deepEqual(byName.file.payload, gif);

  // 2. Link points to a Lottie sticker discovered via GET /stickers/{id} -> rejected cleanly
  const h2 = createHarness({
    platform: "android",
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/888888888888888888") {
        return makeResponse(200, { id: "888888888888888888", name: "Vec", format_type: 3 });
      }
      throw new Error("unexpected GET " + urlPath);
    },
  });

  h2.getAction("Clone Sticker").onPress({
    message: { content: "https://media.discordapp.net/stickers/888888888888888888.png?size=160" },
  });
  await h2.waitForIdle();

  assert.equal(h2.rec.fetchCalls.length, 0);
  assert.match(h2.rec.notifications[0].body, /Lottie/i);
});

function findMountNode(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findMountNode(child, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

function findSheetButton(tree, label) {
  return findMountNode(tree, (n) => n.props && n.props.role === "button" && n.props.accessibilityLabel === label);
}

test("Android openSheet lets user rename emoji inline via changeText/submit and ignores Discord composer events", async () => {
  const png = makePngBytes({ animated: false });
  const mountedId = 0x58000010;
  let confirmSheet = null;
  let h;

  h = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", icon: "abc123", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") {
        return makeResponse(200, {
          id: "1",
          name: "G",
          premium_tier: 0,
          features: [],
          emojis: [{ id: "9", name: "wave", animated: false }],
          stickers: [],
        });
      }
      throw new Error("unexpected GET " + urlPath);
    },
    onSheetOpen(sheet) {
      setImmediate(() => {
        const input = findMountNode(sheet.tree, (n) => n.kind === "input");
        if (!input) {
          const img = findMountNode(sheet.tree, (n) => n.kind === "image");
          assert.ok(img);
          assert.equal(img.props.uri, "https://cdn.discordapp.com/icons/1/abc123.png?size=64");
          findSheetButton(sheet.tree, "G").onPress();
          return;
        }
        confirmSheet = sheet;
        assert.equal(input.props.value, "wave_2");
        assert.deepEqual(Array.from(input.props.on), ["changeText", "submit"]);

        // Discord composer event (node < 0x58000000, non-matching aid) must be ignored.
        h.emitViewEvent("changeText", { node: 42, accessibilityId: "chat.input", payload: { text: "unrelated_chat" } });
        // Mounted node event with object payload ({ text }) and null accessibilityId (mirror omits mounted aids).
        h.emitViewEvent("changeText", { node: mountedId, accessibilityId: null, payload: { text: "temp_name" } });
        // Mounted node event with bare string payload.
        h.emitViewEvent("changeText", { node: mountedId, accessibilityId: null, payload: "cool_wave" });
        // Typing must not call sheet.update (avoids resetting Android EditText cursor/focus).
        assert.equal(sheet.updates.length, 0);

        findSheetButton(sheet.tree, "Clone").onPress();
      });
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<:wave:123456>" } });
  await h.waitForIdle();

  assert.equal(h.rec.sheetCalls.length, 2);
  assert.strictEqual(confirmSheet.closed, true);
  assert.equal(h.rec.eventHandlers.length, 0);
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.path, "/guilds/1/emojis");
  assert.equal(post.body.name, "cool_wave");

  // Also verify keyboard submit event with payload text works for stickers and trims spaces.
  const apng = makePngBytes({ animated: true });
  let postedSticker = null;
  const h2 = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, apng, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/stickers/777") return makeResponse(200, { id: "777", name: "Old", description: "", tags: "hi", format_type: 2 });
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", icon: "a_anim9", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    discordPost: async (urlPath, body, init) => {
      postedSticker = { urlPath, body, init };
      return makeResponse(201, { id: "888" });
    },
    onSheetOpen(sheet) {
      setImmediate(() => {
        if (!findMountNode(sheet.tree, (n) => n.kind === "input")) {
          const img = findMountNode(sheet.tree, (n) => n.kind === "image");
          assert.equal(img.props.uri, "https://cdn.discordapp.com/icons/1/a_anim9.gif?size=64");
          findSheetButton(sheet.tree, "G").onPress();
          return;
        }
        h2.emitViewEvent("submit", {
          node: 10,
          accessibilityId: "moonbird-expression-name-input",
          payload: { text: "  Renamed Sticker  " },
        });
      });
    },
  });

  h2.getAction("Clone Sticker").onPress({ message: { sticker_items: [{ id: "777", name: "Old", format_type: 2 }] } });
  await h2.waitForIdle();

  assert.ok(postedSticker);
  const parts = parseMultipart(postedSticker.body, postedSticker.init.headers["Content-Type"]);
  assert.equal(parts.find((p) => p.name === "name").text, "Renamed Sticker");
  assert.equal(h2.rec.eventHandlers.length, 0);
});

test("Android openSheet redraws inline validation errors preserving draft until valid", async () => {
  const png = makePngBytes({ animated: false });
  let h;

  h = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "No Icon Server", icon: null, owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "No Icon Server", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    onSheetOpen(sheet) {
      setImmediate(() => {
        if (!findMountNode(sheet.tree, (n) => n.kind === "input")) {
          assert.equal(findMountNode(sheet.tree, (n) => n.kind === "image"), null);
          assert.ok(findMountNode(sheet.tree, (n) => n.kind === "text" && n.props.text === "NI"));
          findSheetButton(sheet.tree, "No Icon Server").onPress();
          return;
        }
        h.emitViewEvent("changeText", { node: 0x58000020, accessibilityId: null, payload: "bad name!" });
        findSheetButton(sheet.tree, "Clone").onPress();

        assert.equal(sheet.updates.length, 1);
        const inputAfterErr = findMountNode(sheet.tree, (n) => n.kind === "input");
        assert.equal(inputAfterErr.props.value, "bad name!");
        const errLabel = findMountNode(
          sheet.tree,
          (n) => n.kind === "text" && /letters, digits, and underscores/i.test(n.props.text)
        );
        assert.ok(errLabel);

        h.emitViewEvent("changeText", { node: 0x58000020, accessibilityId: null, payload: "good_name" });
        findSheetButton(sheet.tree, "Clone").onPress();
      });
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<:start:55>" } });
  await h.waitForIdle();

  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.body.name, "good_name");
});

test("Android openSheet handles prefix button, change-guild loop, onDismiss busy reset, and onUnload cleanup", async () => {
  const png = makePngBytes({ animated: false });
  let step = 0;
  let lastSheet = null;
  let pickCount = 0;

  const h = createHarness({
    platform: "android",
    settings: { namePrefix: "mb_" },
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") {
        return makeResponse(200, [
          { id: "1", name: "G1", owner: true, permissions: "0" },
          { id: "2", name: "G2", owner: true, permissions: "0" },
        ]);
      }
      if (urlPath === "/guilds/1" || urlPath === "/guilds/2") {
        return makeResponse(200, { id: urlPath.slice(-1), name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      }
      throw new Error("unexpected GET " + urlPath);
    },
    onSheetOpen(sheet) {
      lastSheet = sheet;
      setImmediate(() => {
        if (!findMountNode(sheet.tree, (n) => n.kind === "input")) {
          pickCount++;
          if (pickCount === 1) {
            findSheetButton(sheet.tree, "G1").onPress();
          } else {
            // Cached slot badge appears on G1 after returning from confirmation.
            assert.ok(findSheetButton(sheet.tree, "G1 (50 free)"));
            findSheetButton(sheet.tree, "G2").onPress();
          }
          return;
        }
        step++;
        if (step === 1) {
          findSheetButton(sheet.tree, "Change server").onPress();
        } else if (step === 2) {
          findSheetButton(sheet.tree, "Use :mb_cat:").onPress();
        }
      });
    },
  });

  h.getAction("Clone Emoji").onPress({ message: { content: "<:cat:99>" } });
  await h.waitForIdle();

  assert.equal(step, 2);
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.path, "/guilds/2/emojis");
  assert.equal(post.body.name, "mb_cat");
  assert.strictEqual(lastSheet.closed, true);

  // onDismiss must clear busy guard and unregister listeners.
  let confirmCount = 0;
  let dismissedSheet = null;
  const h2 = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, png, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    onSheetOpen(sheet) {
      if (!findMountNode(sheet.tree, (n) => n.kind === "input")) {
        setImmediate(() => {
          const btn = findSheetButton(sheet.tree, "G") || findSheetButton(sheet.tree, "G (50 free)");
          btn.onPress();
        });
        return;
      }
      confirmCount++;
      dismissedSheet = sheet;
      if (confirmCount === 1) {
        setImmediate(() => sheet.options.onDismiss());
      }
    },
  });

  h2.getAction("Clone Emoji").onPress({ message: { content: "<:dd:101>" } });
  await h2.waitForIdle();
  assert.equal(h2.rec.eventHandlers.length, 0);

  // Second run must open cleanly (not blocked by isBusy), then onUnload closes sheet & removes listeners.
  h2.getAction("Clone Emoji").onPress({ message: { content: "<:dd:101>" } });
  await h2.waitForIdle();
  assert.equal(confirmCount, 2);
  assert.equal(h2.rec.eventHandlers.length, 2);
  for (const fn of h2.rec.unloads) fn();
  assert.strictEqual(dismissedSheet.closed, true);
  assert.equal(h2.rec.eventHandlers.length, 0);
});

test("Android falls back to choose() when openSheet throws or returns null", async () => {
  const png = makePngBytes({ animated: false });
  for (const openSheet of [
    () => { throw new Error("sheet unsupported"); },
    () => null,
  ]) {
    const h = createHarness({
      platform: "android",
      chooseQueue: [0, 0],
      openSheet,
      fetch: async () => makeResponse(200, png, "image/png"),
      discordGet: async (urlPath) => {
        if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
        if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
        throw new Error("unexpected GET " + urlPath);
      },
    });

    h.getAction("Clone Emoji").onPress({ message: { content: "<:fb:202>" } });
    await h.waitForIdle();

    assert.equal(h.rec.chooseCalls.length, 2);
    assert.equal(h.rec.eventHandlers.length, 0);
    assert.equal(h.rec.discordCalls.filter((c) => c.method === "POST").length, 1);
  }
});

test("detects Klipy/Tenor/Giphy gifv embeds, GIF image embeds, attachments, and links while ignoring rich previews and wiki pages", () => {
  const h = createHarness({ platform: "android" });
  const emojiAct = h.getAction("Clone Emoji");
  const stickerAct = h.getAction("Clone Sticker");

  const positives = [
    {
      content: "[]\n(https://klipy.com/gifs/lovekisscherishhug-member)",
      embeds: [{
        type: "gifv",
        url: "https://klipy.com/gifs/lovekisscherishhug-member",
        thumbnail: { url: "https://static.klipy.com/ii/abc/12/34/xyz.gif" },
        video: { url: "https://static.klipy.com/ii/abc/12/34/xyz.mp4" },
      }],
    },
    {
      content: "https://tenor.com/view/cat-jam-gif-123456",
      embeds: [{
        type: "gifv",
        url: "https://tenor.com/view/cat-jam-gif-123456",
        video: { url: "https://media.tenor.com/abc/cat-jam.mp4" },
      }],
    },
    {
      content: "",
      embeds: [{
        type: "image",
        url: "https://example.com/spin.gif",
        image: { url: "https://example.com/spin.gif" },
      }],
    },
    {
      content: "",
      attachments: [{ id: "1", filename: "wave.gif", content_type: "image/gif", url: "https://cdn.discordapp.com/attachments/1/2/wave.gif" }],
    },
    { content: "check https://example.com/party.gif?size=full" },
  ];
  for (const msg of positives) {
    assert.strictEqual(emojiAct.visible({ message: msg }), true, `emoji visible=true for ${JSON.stringify(msg)}`);
    assert.strictEqual(stickerAct.visible({ message: msg }), true, `sticker visible=true for ${JSON.stringify(msg)}`);
  }

  const negatives = [
    { content: "https://example.com/page", embeds: [{ type: "rich", url: "https://example.com/page", thumbnail: { url: "https://example.com/og.png" } }] },
    { content: "https://en.wikipedia.org/wiki/File:Spin.gif" },
    { content: "https://github.com/org/repo/blob/main/demo.gif" },
  ];
  for (const msg of negatives) {
    assert.strictEqual(emojiAct.visible({ message: msg }), false, `emoji visible=false for ${JSON.stringify(msg)}`);
    assert.strictEqual(stickerAct.visible({ message: msg }), false, `sticker visible=false for ${JSON.stringify(msg)}`);
  }

  const hOff = createHarness({ platform: "android", settings: { cloneEmbeddedGifs: false } });
  assert.strictEqual(hOff.getAction("Clone Emoji").visible({ message: positives[0] }), false);
  assert.strictEqual(hOff.getAction("Clone Sticker").visible({ message: positives[0] }), false);
});

test("clones Klipy gifv embed as emoji and sticker using GIF proxy fallback without calling GET /stickers/{id}", async () => {
  const gif = makeGifBytes("GIF89a", [0x01, 0x02, 0x03, 0x04, 0x3B]);
  const klipyMsg = {
    content: "[]\n(https://klipy.com/gifs/lovekisscherishhug-member)",
    embeds: [{
      type: "gifv",
      url: "https://klipy.com/gifs/lovekisscherishhug-member",
      thumbnail: {
        url: "https://static.klipy.com/ii/abc/12/34/xyz.gif",
        proxy_url: "https://images-ext-1.discordapp.net/external/tok/https/static.klipy.com/ii/abc/12/34/xyz.gif",
      },
      video: { url: "https://static.klipy.com/ii/abc/12/34/xyz.mp4" },
    }],
  };

  // Emoji clone falls back from 403 origin to Discord proxy_url and preserves GIF bytes.
  const fetched = [];
  const hEmoji = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      fetched.push(url);
      if (url.startsWith("https://static.klipy.com/")) return makeResponse(403, "blocked");
      return makeResponse(200, gif, "image/gif");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  hEmoji.getAction("Clone Emoji").onPress({ message: klipyMsg });
  await hEmoji.waitForIdle();

  assert.equal(fetched[0], "https://static.klipy.com/ii/abc/12/34/xyz.gif");
  assert.equal(fetched[1], "https://images-ext-1.discordapp.net/external/tok/https/static.klipy.com/ii/abc/12/34/xyz.gif");
  const emojiPost = hEmoji.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(emojiPost.path, "/guilds/1/emojis");
  assert.equal(emojiPost.body.name, "lovekisscherishhug_member");
  assert.equal(emojiPost.body.image, "data:image/gif;base64," + Buffer.from(gif).toString("base64"));

  // Sticker clone skips GET /stickers/... and uploads multipart GIF with space-separated name.
  let stickerPost = null;
  const hSticker = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async () => makeResponse(200, gif, "image/gif"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
    discordPost: async (urlPath, body, init) => {
      stickerPost = { urlPath, body, init };
      return makeResponse(201, { id: "900" });
    },
  });
  hSticker.getAction("Clone Sticker").onPress({ message: klipyMsg });
  await hSticker.waitForIdle();

  assert.ok(stickerPost);
  assert.equal(hSticker.rec.discordCalls.some((c) => c.path.startsWith("/stickers/")), false);
  const parts = parseMultipart(stickerPost.body, stickerPost.init.headers["Content-Type"]);
  assert.equal(parts.find((p) => p.name === "name").text, "lovekisscherishhug member");
  assert.equal(parts.find((p) => p.name === "file").filename, "sticker.gif");
  assert.deepEqual(parts.find((p) => p.name === "file").payload, gif);
});

test("embedded GIF handles video-only, static preview warning, WebP rejection, and oversized GIF errors", async () => {
  // 1. Video-only gifv embed (no thumbnail/image) -> clear MP4/WebM error.
  const hVid = createHarness({ platform: "android" });
  hVid.getAction("Clone Emoji").onPress({
    message: { embeds: [{ type: "gifv", url: "https://klipy.com/gifs/only-mp4", video: { url: "https://static.klipy.com/x.mp4" } }] },
  });
  await hVid.waitForIdle();
  assert.match(hVid.rec.notifications[0].body, /MP4\/WebM/i);

  // 2. gifv with static PNG thumbnail + MP4 video -> warns before cloning.
  const staticPng = makePngBytes({ animated: false });
  const hStatic = createHarness({
    platform: "android",
    chooseQueue: [0, 1], // pick guild, then cancel at confirmation
    fetch: async () => makeResponse(200, staticPng, "image/png"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  hStatic.getAction("Clone Emoji").onPress({
    message: {
      embeds: [{
        type: "gifv",
        url: "https://tenor.com/view/test-gif-123",
        thumbnail: { url: "https://media.tenor.com/abc/still.png" },
        video: { url: "https://media.tenor.com/abc/clip.mp4" },
      }],
    },
  });
  await hStatic.waitForIdle();
  assert.match(hStatic.rec.chooseCalls[1].message, /static preview/i);
  assert.equal(hStatic.rec.discordCalls.filter((c) => c.method === "POST").length, 0);

  // 3. WebP-only gifv thumbnail -> rejected cleanly.
  const webp = makeWebpBytes({ animated: true });
  const hWebp = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, webp, "image/webp"),
  });
  hWebp.getAction("Clone Sticker").onPress({
    message: {
      embeds: [{
        type: "gifv",
        url: "https://giphy.com/gifs/cool-wave-abc123",
        thumbnail: { url: "https://media.giphy.com/media/abc123/giphy.webp" },
      }],
    },
  });
  await hWebp.waitForIdle();
  assert.match(hWebp.rec.notifications[0].body, /image\/webp/i);

  // 4. Oversized GIF (>256 KiB for emoji) -> clear size error.
  const bigGif = makeGifBytes("GIF89a", new Array(270 * 1024).fill(1));
  const hBig = createHarness({
    platform: "android",
    fetch: async () => makeResponse(200, bigGif, "image/gif"),
  });
  hBig.getAction("Clone Emoji").onPress({
    message: { content: "https://example.com/huge.gif" },
  });
  await hBig.waitForIdle();
  assert.match(hBig.rec.notifications[0].body, /exceeds 256\.0 KiB/i);
});

test("deduplicates direct GIF link when auto-embedded and clones GIF attachments", async () => {
  const gif = makeGifBytes("GIF89a", [0x09, 0x08, 0x07, 0x3B]);
  const h = createHarness({
    platform: "android",
    chooseQueue: [0, 0], // no pickEmoji prompt because embed + text URL deduped to 1 item
    fetch: async () => makeResponse(200, gif, "image/gif"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h.getAction("Clone Emoji").onPress({
    message: {
      content: "https://example.com/cat.gif?v=1",
      embeds: [{ type: "image", url: "https://example.com/cat.gif", thumbnail: { url: "https://example.com/cat.gif" } }],
    },
  });
  await h.waitForIdle();
  assert.equal(h.rec.chooseCalls[0].title, "Clone emoji to which server?");
  const post = h.rec.discordCalls.find((c) => c.method === "POST");
  assert.equal(post.body.name, "cat");

  // Attachment GIF
  const hAtt = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async () => makeResponse(200, gif, "image/gif"),
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  hAtt.getAction("Clone Emoji").onPress({
    message: {
      content: "",
      attachments: [{ id: "5", filename: "cute-cat.gif", content_type: "image/gif", url: "https://cdn.discordapp.com/attachments/1/2/cute-cat.gif?ex=1" }],
    },
  });
  await hAtt.waitForIdle();
  assert.equal(hAtt.rec.discordCalls.find((c) => c.method === "POST").body.name, "cute_cat");
});

test("gifv WebP embed probes .gif sibling and Discord proxy format=gif before WebP error", async () => {
  const gif = makeGifBytes("GIF89a", [0x01, 0x02, 0x03, 0x3B]);
  const requested = [];
  const h = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      requested.push(url);
      if (url === "https://static.klipy.com/ii/abc/12/34/item.gif") return makeResponse(200, gif, "image/gif");
      return makeResponse(404, "missing");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h.getAction("Clone Sticker").onPress({
    message: {
      embeds: [{
        type: "gifv",
        url: "https://klipy.com/gifs/love-member",
        thumbnail: {
          url: "https://static.klipy.com/ii/abc/12/34/item.webp",
          proxy_url: "https://images-ext-1.discordapp.net/external/tok/https/static.klipy.com/ii/abc/12/34/item.webp?format=webp",
        },
      }],
    },
  });
  await h.waitForIdle();
  assert.equal(requested[0], "https://static.klipy.com/ii/abc/12/34/item.gif");
  assert.equal(h.rec.discordCalls.filter((c) => c.method === "POST").length, 1);

  // Proxy format=gif fallback when origin .gif returns 404.
  const requested2 = [];
  const h2 = createHarness({
    platform: "android",
    chooseQueue: [0, 0],
    fetch: async (url) => {
      requested2.push(url);
      if (url.includes("format=gif")) return makeResponse(200, gif, "image/gif");
      return makeResponse(404, "missing");
    },
    discordGet: async (urlPath) => {
      if (urlPath === "/users/@me/guilds") return makeResponse(200, [{ id: "1", name: "G", owner: true, permissions: "0" }]);
      if (urlPath === "/guilds/1") return makeResponse(200, { id: "1", name: "G", premium_tier: 0, features: [], emojis: [], stickers: [] });
      throw new Error("unexpected GET " + urlPath);
    },
  });
  h2.getAction("Clone Emoji").onPress({
    message: {
      embeds: [{
        type: "gifv",
        url: "https://klipy.com/gifs/love-member",
        thumbnail: {
          url: "https://static.klipy.com/ii/abc/12/34/item.webp",
          proxy_url: "https://images-ext-1.discordapp.net/external/tok/https/static.klipy.com/ii/abc/12/34/item.webp?format=webp",
        },
      }],
    },
  });
  await h2.waitForIdle();
  assert.ok(requested2.some((u) => u.includes("format=gif")));
  assert.equal(h2.rec.discordCalls.filter((c) => c.method === "POST").length, 1);
});






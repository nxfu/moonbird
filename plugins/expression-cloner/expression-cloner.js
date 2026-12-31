// @description Clone custom emojis, stickers, and embedded GIFs from message menus.
// @version 1.3.0
// @author nxfu
// @permissions discord http hooks

"use strict";

const MAX_EMOJI_BYTES = 256 * 1024;
const MAX_STICKER_BYTES = 512 * 1024;
const MIN_EMOJI_NAME = 2;
const MAX_EMOJI_NAME = 32;
const MIN_STICKER_NAME = 2;
const MAX_STICKER_NAME = 30;
const MAX_STICKER_DESC = 100;
const MAX_STICKER_TAGS = 200;

const STICKER_FORMAT = { PNG: 1, APNG: 2, LOTTIE: 3, GIF: 4 };
const EMOJI_TIER_LIMITS = { 0: 50, 1: 100, 2: 150, 3: 250 };
const STICKER_TIER_LIMITS = { 0: 5, 1: 15, 2: 30, 3: 60 };
const EMOJI_SIZES = [128, 96, 64, 48, 32];
const STICKER_SIZES = [320, 256, 160, 128, 96, 64];

const SLOT_CACHE_TTL_MS = 60 * 1000;
const STORAGE_LAST_GUILD = "lastGuildId";
const B64_TABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// ADMINISTRATOR (3), MANAGE_GUILD_EXPRESSIONS (30), CREATE_GUILD_EXPRESSIONS (43)
const PERM_BITS = [3, 30, 43];
const PERM_POW2 = { 3: "8", 30: "1073741824", 43: "8796093022208" };

const settings = phoenix.settings.define({
  showEmojiAction: {
    type: "switch",
    title: "Show Clone Emoji",
    description: "Add Clone Emoji to the message menu when custom emojis or reactions are present",
    default: true,
  },
  showStickerAction: {
    type: "switch",
    title: "Show Clone Sticker",
    description: "Add Clone Sticker to the message menu for PNG, APNG, and GIF stickers",
    default: true,
  },
  preserveAnimated: {
    type: "switch",
    title: "Preserve animated GIF/APNG",
    description: "Upload unmodified animated files whenever they fit Discord's size limits",
    default: true,
  },
  cloneEmbeddedGifs: {
    type: "switch",
    title: "Clone embedded GIFs",
    description: "Show clone actions for gifv embeds, GIF links, and GIF attachments",
    default: true,
  },
  preferredGuildId: {
    type: "text",
    title: "Preferred server ID",
    description: "Server ID to pin at the top of the picker",
    default: "",
  },
  namePrefix: {
    type: "text",
    title: "Name prefix",
    description: "Optional prefix offered during confirmation",
    default: "",
  },
  customNextName: {
    type: "text",
    title: "Custom name override",
    description: "Optional fallback name when inline editing isn't available",
    default: "",
  },
  defaultStickerTags: {
    type: "text",
    title: "Fallback sticker emoji tag",
    description: "Used when a source sticker has empty tags",
    default: "👻",
  },
  emojiFallbackSize: {
    type: "select",
    title: "Emoji fallback size",
    description: "Largest size tried if an original emoji exceeds 256 KiB",
    options: [
      { value: "128", label: "128 px" },
      { value: "96", label: "96 px" },
      { value: "64", label: "64 px" },
      { value: "48", label: "48 px" },
    ],
    default: "128",
  },
});

let isBusy = false;
let activeClose = null;
const slotCache = new Map();

function isMobile() {
  return phoenix.platform === "android" || phoenix.platform === "ios";
}

function errMsg(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  return typeof err.message === "string" && err.message ? err.message : String(err);
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  return n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KiB";
}

function toast(text) {
  try {
    phoenix.ui.toast(String(text));
  } catch (err) {
    phoenix.log.warn("[expression-cloner] toast:", errMsg(err));
  }
}

function notify(title, body, isError) {
  try {
    phoenix.ui.notify({
      title: String(title),
      body: body ? String(body) : undefined,
      accent: isError ? 0xFFDA373C : 0xFF23A55A,
      durationMs: isError ? 6000 : 4000,
    });
  } catch {
    toast(body ? title + ": " + body : title);
  }
}

// Pure-JS encoders because QuickJS has no btoa, TextEncoder, FormData, or URL.
function encodeBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64_TABLE[(n >> 18) & 63];
    out += B64_TABLE[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64_TABLE[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64_TABLE[n & 63] : "=";
  }
  return out;
}

function utf8Encode(input) {
  const str = String(input);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        code = ((code - 0xD800) << 10) + (next - 0xDC00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
    } else if (code < 0x10000) {
      out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
    } else {
      out.push(
        0xF0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3F),
        0x80 | ((code >> 6) & 0x3F),
        0x80 | (code & 0x3F)
      );
    }
  }
  return new Uint8Array(out);
}

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

function makeBoundary() {
  let hex = "";
  try {
    const raw = phoenix.randomBytes(12);
    for (let i = 0; i < raw.length; i++) hex += raw[i].toString(16).padStart(2, "0");
  } catch {
    for (let i = 0; i < 24; i++) hex += Math.floor(Math.random() * 16).toString(16);
  }
  return "----MoonbirdExprCloner" + hex;
}

function cleanHeaderToken(val) {
  return String(val).replace(/[\r\n"]/g, "_");
}

function buildMultipart(fields, file) {
  const boundary = makeBoundary();
  const chunks = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    chunks.push(utf8Encode(
      "--" + boundary + "\r\n" +
      'Content-Disposition: form-data; name="' + cleanHeaderToken(f.name) + '"\r\n' +
      "Content-Type: text/plain; charset=utf-8\r\n\r\n"
    ));
    chunks.push(utf8Encode(f.value));
    chunks.push(utf8Encode("\r\n"));
  }
  chunks.push(utf8Encode(
    "--" + boundary + "\r\n" +
    'Content-Disposition: form-data; name="' + cleanHeaderToken(file.name) +
    '"; filename="' + cleanHeaderToken(file.filename) + '"\r\n' +
    "Content-Type: " + file.contentType + "\r\n\r\n"
  ));
  chunks.push(file.bytes);
  chunks.push(utf8Encode("\r\n--" + boundary + "--\r\n"));
  return {
    body: concatBytes(chunks),
    contentType: "multipart/form-data; boundary=" + boundary,
  };
}

function queryParam(query, key) {
  if (!query) return null;
  const parts = query.split("&");
  const prefix = key + "=";
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].indexOf(prefix) === 0) {
      const raw = parts[i].slice(prefix.length).replace(/\+/g, " ");
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function readU32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

function hasApngControlChunk(bytes) {
  if (bytes.length < 24) return false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const chunkLen = readU32BE(bytes, offset);
    const t0 = bytes[offset + 4];
    const t1 = bytes[offset + 5];
    const t2 = bytes[offset + 6];
    const t3 = bytes[offset + 7];
    if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4C) return true; // acTL
    if (
      (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) || // IDAT
      (t0 === 0x49 && t1 === 0x45 && t2 === 0x4E && t3 === 0x44)    // IEND
    ) {
      return false;
    }
    const next = offset + 12 + chunkLen;
    if (next <= offset || next > bytes.length) break;
    offset = next;
  }
  return false;
}

function detectImageFormat(bytes) {
  if (!bytes || bytes.length < 6) return null;
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return { ext: "gif", mime: "image/gif", animated: true, label: "Animated GIF" };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
    bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    const animated = hasApngControlChunk(bytes);
    return {
      ext: "png",
      mime: "image/png",
      animated,
      label: animated ? "Animated APNG" : "Static PNG",
    };
  }
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return { ext: "jpg", mime: "image/jpeg", animated: false, label: "JPEG" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const animated =
      bytes.length >= 21 &&
      bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58 &&
      (bytes[20] & 0x02) !== 0;
    return { ext: "webp", mime: "image/webp", animated, label: animated ? "Animated WebP" : "WebP" };
  }
  return null;
}

function hasDecimalBit(decStr, bit) {
  let digits = decStr.trim();
  if (!/^\d+$/.test(digits)) return false;
  for (let shift = 0; shift < bit; shift++) {
    let carry = 0;
    let next = "";
    for (let i = 0; i < digits.length; i++) {
      const val = carry * 10 + (digits.charCodeAt(i) - 48);
      const q = Math.floor(val / 2);
      carry = val % 2;
      if (next.length > 0 || q > 0) next += String(q);
    }
    digits = next || "0";
    if (digits === "0") return false;
  }
  return ((digits.charCodeAt(digits.length - 1) - 48) & 1) === 1;
}

// Bit 43 overflows JS 32-bit bitwise shifts, so use BigInt with a decimal-string fallback.
function canCreateExpressions(owner, permissions) {
  if (owner === true) return true;
  if (permissions === undefined || permissions === null) return false;
  const raw = String(permissions).trim();
  if (!/^\d+$/.test(raw)) return false;
  if (typeof BigInt === "function") {
    try {
      const bits = BigInt(raw);
      return (
        (bits & (BigInt(1) << BigInt(3))) !== BigInt(0) ||
        (bits & (BigInt(1) << BigInt(30))) !== BigInt(0) ||
        (bits & (BigInt(1) << BigInt(43))) !== BigInt(0)
      );
    } catch {}
  }
  for (let i = 0; i < PERM_BITS.length; i++) {
    const bit = PERM_BITS[i];
    if (raw === PERM_POW2[bit] || hasDecimalBit(raw, bit)) return true;
  }
  return false;
}

function emojiLimitFor(tier, features) {
  const base = EMOJI_TIER_LIMITS[tier in EMOJI_TIER_LIMITS ? tier : 0];
  return Array.isArray(features) && features.indexOf("MORE_EMOJI") !== -1 ? Math.max(base, 200) : base;
}

function stickerLimitFor(tier, features) {
  const t = tier in STICKER_TIER_LIMITS ? tier : 0;
  if (t === 3 && Array.isArray(features) && features.indexOf("MORE_STICKERS") !== -1) return 120;
  return STICKER_TIER_LIMITS[t];
}

function computeSlots(guild, emojis, stickers) {
  const tier = typeof guild.premium_tier === "number" ? guild.premium_tier : 0;
  const features = Array.isArray(guild.features) ? guild.features : [];
  const emojiLimit = emojiLimitFor(tier, features);
  const stickerLimit = stickerLimitFor(tier, features);

  let staticUsed = 0;
  let animUsed = 0;
  for (let i = 0; i < emojis.length; i++) {
    const e = emojis[i];
    if (!e || e.managed) continue;
    if (e.animated) animUsed++;
    else staticUsed++;
  }
  const stickerUsed = stickers.length;

  return {
    premiumTier: tier,
    emojiLimit,
    stickerLimit,
    staticUsed,
    animUsed,
    stickerUsed,
    emojiStaticFree: Math.max(0, emojiLimit - staticUsed),
    emojiAnimFree: Math.max(0, emojiLimit - animUsed),
    stickerFree: Math.max(0, stickerLimit - stickerUsed),
  };
}

function sanitizeEmojiName(raw, prefix) {
  let out = ((prefix || "") + (raw || "")).replace(/[^a-zA-Z0-9_]/g, "").slice(0, MAX_EMOJI_NAME);
  if (!out) out = "emoji";
  while (out.length < MIN_EMOJI_NAME) out += "_";
  return out;
}

function sanitizeStickerName(raw, prefix) {
  let out = ((prefix || "") + (raw || "")).trim().slice(0, MAX_STICKER_NAME).trim();
  if (!out) out = "sticker";
  while (out.length < MIN_STICKER_NAME) out += "_";
  return out;
}

function validateEmojiName(name) {
  if (typeof name !== "string") return "Name must be text.";
  if (name.length < MIN_EMOJI_NAME || name.length > MAX_EMOJI_NAME) return "Emoji name must be 2 to 32 characters.";
  if (!/^[a-zA-Z0-9_]+$/.test(name)) return "Emoji name may only contain letters, digits, and underscores.";
  return null;
}

function validateStickerName(name) {
  if (typeof name !== "string") return "Name must be text.";
  const len = name.trim().length;
  return len < MIN_STICKER_NAME || len > MAX_STICKER_NAME ? "Sticker name must be 2 to 30 characters." : null;
}

function uniqueName(baseName, existingNames, isSticker) {
  if (!existingNames.has(baseName.toLowerCase())) return baseName;
  const maxLen = isSticker ? MAX_STICKER_NAME : MAX_EMOJI_NAME;
  for (let n = 2; n <= 99; n++) {
    const suffix = "_" + n;
    const candidate = baseName.slice(0, maxLen - suffix.length) + suffix;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
  }
  return baseName;
}

function parseCdnAsset(rawUrl, linkLabel) {
  if (typeof rawUrl !== "string") return null;
  const cleaned = rawUrl.trim().replace(/[.,!?;:]+$/, "");
  const m = /^https?:\/\/(?:(?:cdn|media)\.discord(?:app)?\.(?:com|net)|images-ext-\d+\.discordapp\.net\/external\/[^/]+\/https?\/(?:cdn|media)\.discord(?:app)?\.(?:com|net))\/(emojis|stickers)\/(\d{5,22})\.(png|apng|gif|webp|jpe?g)(?:\?([^#]*))?(?:#.*)?$/i.exec(cleaned);
  if (!m) return null;
  const kind = m[1].toLowerCase() === "stickers" ? "sticker" : "emoji";
  const ext = m[3].toLowerCase();
  const query = m[4] || "";
  const qName = queryParam(query, "name");
  const qAnim = (queryParam(query, "animated") || "").toLowerCase();
  const qFmt = (queryParam(query, "format") || "").toLowerCase();
  const animated = ext === "gif" || ext === "apng" || qFmt === "gif" || qAnim === "true" || qAnim === "1";
  const label = typeof linkLabel === "string" ? linkLabel.trim().replace(/^:+|:+$/g, "") : "";
  const usableLabel = label && !/^https?:\/\//i.test(label) ? label : "";
  return { kind, id: m[2], ext, animated, rawName: qName || usableLabel || "" };
}

function collectCdnAssetsFromText(content, targetKind, onAsset) {
  if (!content) return;
  const mdRe = /\[([^\]\n]{1,64})\]\((https?:\/\/[^\s)<>]+)\)/g;
  let m;
  while ((m = mdRe.exec(content)) !== null) {
    const asset = parseCdnAsset(m[2], m[1]);
    if (asset && asset.kind === targetKind) onAsset(asset);
  }
  const urlRe = /https?:\/\/[^\s)>\]"']+/gi;
  while ((m = urlRe.exec(content)) !== null) {
    const asset = parseCdnAsset(m[0], "");
    if (asset && asset.kind === targetKind) onAsset(asset);
  }
}

function collectCdnAssetsFromEmbeds(embeds, targetKind, onAsset) {
  if (!Array.isArray(embeds)) return;
  for (let i = 0; i < embeds.length; i++) {
    const e = embeds[i];
    if (!e || typeof e !== "object") continue;
    const label = typeof e.title === "string" ? e.title : "";
    const urls = [
      e.url,
      e.image && e.image.url,
      e.image && e.image.proxy_url,
      e.thumbnail && e.thumbnail.url,
      e.thumbnail && e.thumbnail.proxy_url,
      e.video && e.video.url,
      e.video && e.video.proxy_url,
    ];
    for (let u = 0; u < urls.length; u++) {
      const asset = parseCdnAsset(urls[u], label);
      if (asset && asset.kind === targetKind) onAsset(asset);
    }
    if (typeof e.description === "string") {
      collectCdnAssetsFromText(e.description, targetKind, onAsset);
    }
  }
}

function messageSources(message) {
  const sources = [message];
  if (Array.isArray(message.message_snapshots)) {
    for (let i = 0; i < message.message_snapshots.length; i++) {
      const snap = message.message_snapshots[i] && message.message_snapshots[i].message;
      if (snap) sources.push(snap);
    }
  }
  return sources;
}

function stripUrlQuery(rawUrl) {
  return String(rawUrl).trim().replace(/[.,!?;:]+$/, "").split(/[?#]/)[0];
}

function isVideoUrl(rawUrl) {
  return /\.(?:mp4|webm|mov|m4v)$/i.test(stripUrlQuery(rawUrl));
}

function isGifUrl(rawUrl) {
  return /\.gif$/i.test(stripUrlQuery(rawUrl));
}

function isImageUrl(rawUrl) {
  return /\.(?:gif|apng|png|webp|jpe?g)$/i.test(stripUrlQuery(rawUrl));
}

function isDiscordProxyUrl(rawUrl) {
  return /^https?:\/\/(?:media\.discordapp\.net|images-ext-\d+\.discordapp\.net)\//i.test(rawUrl);
}

function isNonMediaGifPage(rawUrl) {
  return /\/(?:wiki|blob)\//i.test(stripUrlQuery(rawUrl));
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function stripTrailingDigits(slug) {
  const idx = slug.lastIndexOf("-");
  if (idx === -1) return slug;
  return /^\d+$/.test(slug.slice(idx + 1)) ? slug.slice(0, idx) : slug;
}

function deriveMediaName(pageUrl, mediaUrl, fallbackLabel, forSticker) {
  let raw = "";
  const candidates = [pageUrl, mediaUrl];
  for (let i = 0; i < candidates.length && !raw; i++) {
    const u = candidates[i];
    if (typeof u !== "string" || !u) continue;
    const base = stripUrlQuery(u);
    const m = /^https?:\/\/(?:www\.)?(klipy\.com|tenor\.com|giphy\.com)\/(gifs|view)\/([^/?#]+)/i.exec(base);
    if (m) {
      const host = m[1].toLowerCase();
      const slug = safeDecode(m[3]);
      if (host === "tenor.com") raw = stripTrailingDigits(slug).replace(/-gif$/i, "");
      else if (host === "klipy.com") raw = stripTrailingDigits(slug);
      else if (host === "giphy.com") {
        const dash = slug.lastIndexOf("-");
        raw = dash > 0 ? slug.slice(0, dash) : slug;
      }
      break;
    }
  }
  if (!raw && typeof mediaUrl === "string" && mediaUrl) {
    const base = stripUrlQuery(mediaUrl);
    const slash = base.lastIndexOf("/");
    const file = slash >= 0 ? base.slice(slash + 1) : base;
    const stem = safeDecode(file).replace(/\.(?:gif|apng|png|webp|jpe?g)$/i, "");
    if (stem && !/^https?$/i.test(stem)) raw = stem;
  }
  if (!raw && typeof fallbackLabel === "string") {
    const label = fallbackLabel.trim();
    if (label && !/^https?:\/\//i.test(label)) raw = label.replace(/\.(?:gif|apng|png|webp|jpe?g)$/i, "");
  }
  raw = (raw || "gif").trim();
  if (forSticker) return sanitizeStickerName(raw.replace(/[-_]+/g, " ").replace(/\s+/g, " "));
  return sanitizeEmojiName(raw.replace(/[-\s]+/g, "_"));
}

function addCandidate(list, seen, rawUrl, tier) {
  if (typeof rawUrl !== "string") return;
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
  if (isVideoUrl(url) || isNonMediaGifPage(url)) return;
  if (parseCdnAsset(url, "")) return;
  seen.add(url);
  list.push({ url, tier });
}

function collectEmbedMediaCandidates(embed) {
  const ranked = [];
  const seen = new Set();
  let hasVideoUrl = false;
  const fields = [embed.image, embed.thumbnail, embed.video];

  const isGifv = typeof embed.type === "string" && embed.type.toLowerCase() === "gifv";

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f || typeof f !== "object") continue;
    const urls = [f.url, f.proxy_url];
    for (let u = 0; u < urls.length; u++) {
      const url = urls[u];
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
      if (isVideoUrl(url)) {
        hasVideoUrl = true;
        continue;
      }
      if (parseCdnAsset(url, "")) continue;
      const isProxy = isDiscordProxyUrl(url);
      if (isGifUrl(url)) {
        addCandidate(ranked, seen, url, isProxy ? 1 : 0);
      } else if (i < 2 && (isImageUrl(url) || isProxy)) {
        if (isGifv) {
          if (isProxy && /([?&]format=)webp(?:&|$)/i.test(url)) {
            addCandidate(ranked, seen, url.replace(/([?&]format=)webp(?=&|$)/i, "$1gif"), 2);
          } else if (/\.webp(?=[?#]|$)/i.test(url)) {
            addCandidate(ranked, seen, url.replace(/\.webp(?=[?#]|$)/i, ".gif"), isProxy ? 2 : 1);
          }
        }
        addCandidate(ranked, seen, url, 3);
      }
    }
  }

  if (typeof embed.url === "string" && isGifUrl(embed.url) && !isNonMediaGifPage(embed.url)) {
    addCandidate(ranked, seen, embed.url, isDiscordProxyUrl(embed.url) ? 1 : 0);
  }

  ranked.sort(function (a, b) { return a.tier - b.tier; });
  return {
    candidates: ranked.map(function (r) { return r.url; }),
    hasVideoUrl,
  };
}

function extractMessageMedia(message) {
  if (!message || !settings.cloneEmbeddedGifs) return [];
  const out = [];
  const seenKeys = new Set();
  const seenUrls = new Set();

  const addMedia = function (pageUrl, candidates, label, hasVideoOnly) {
    const first = candidates[0] || pageUrl || "";
    if (!first) return;
    const key = stripUrlQuery(pageUrl || first).toLowerCase();
    if (seenKeys.has(key)) return;
    for (let i = 0; i < candidates.length; i++) {
      if (seenUrls.has(stripUrlQuery(candidates[i]).toLowerCase())) return;
    }
    seenKeys.add(key);
    for (let i = 0; i < candidates.length; i++) seenUrls.add(stripUrlQuery(candidates[i]).toLowerCase());
    out.push({
      isMedia: true,
      id: "media:" + key,
      name: deriveMediaName(pageUrl, first, label, false),
      stickerName: deriveMediaName(pageUrl, first, label, true),
      animated: true,
      format_type: STICKER_FORMAT.GIF,
      candidates,
      hasVideoOnly: Boolean(hasVideoOnly),
    });
  };

  const sources = messageSources(message);
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    if (Array.isArray(src.embeds)) {
      for (let i = 0; i < src.embeds.length; i++) {
        const e = src.embeds[i];
        if (!e || typeof e !== "object") continue;
        const type = typeof e.type === "string" ? e.type.toLowerCase() : "";
        const { candidates, hasVideoUrl } = collectEmbedMediaCandidates(e);
        const embedHasGif =
          (typeof e.url === "string" && isGifUrl(e.url) && !isNonMediaGifPage(e.url) && !parseCdnAsset(e.url, "")) ||
          candidates.some(isGifUrl);
        if (type === "gifv" || (type === "image" && embedHasGif)) {
          if (candidates.length > 0 || hasVideoUrl) {
            addMedia(e.url || "", candidates, e.title || "", hasVideoUrl);
          }
        }
      }
    }

    if (Array.isArray(src.attachments)) {
      for (let i = 0; i < src.attachments.length; i++) {
        const att = src.attachments[i];
        if (!att || typeof att !== "object") continue;
        const ct = typeof att.content_type === "string" ? att.content_type.toLowerCase() : "";
        const name = typeof att.filename === "string" ? att.filename : "";
        const url = typeof att.url === "string" ? att.url : "";
        const proxy = typeof att.proxy_url === "string" ? att.proxy_url : "";
        const isGif = ct.indexOf("image/gif") === 0 || isGifUrl(url) || isGifUrl(proxy) || /\.gif$/i.test(name);
        if (!isGif) continue;
        const ranked = [];
        const seen = new Set();
        addCandidate(ranked, seen, url, 0);
        addCandidate(ranked, seen, proxy, 1);
        if (ranked.length > 0) {
          addMedia(url || proxy, ranked.map(function (r) { return r.url; }), name, false);
        }
      }
    }
  }

  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    const texts = [];
    if (typeof src.content === "string") texts.push(src.content);
    if (Array.isArray(src.embeds)) {
      for (let i = 0; i < src.embeds.length; i++) {
        if (src.embeds[i] && typeof src.embeds[i].description === "string") {
          texts.push(src.embeds[i].description);
        }
      }
    }
    for (let t = 0; t < texts.length; t++) {
      const text = texts[t];
      const mdRe = /\[([^\]\n]{1,64})\]\((https?:\/\/[^\s)<>]+)\)/g;
      let m;
      while ((m = mdRe.exec(text)) !== null) {
        const cleaned = m[2].trim().replace(/[.,!?;:]+$/, "");
        if (isGifUrl(cleaned) && !isNonMediaGifPage(cleaned) && !parseCdnAsset(cleaned, "")) {
          addMedia(cleaned, [cleaned], m[1], false);
        }
      }
      const urlRe = /https?:\/\/[^\s)>\]"']+/gi;
      while ((m = urlRe.exec(text)) !== null) {
        const cleaned = m[0].trim().replace(/[.,!?;:]+$/, "");
        if (isGifUrl(cleaned) && !isNonMediaGifPage(cleaned) && !parseCdnAsset(cleaned, "")) {
          addMedia(cleaned, [cleaned], "", false);
        }
      }
    }
  }
  return out;
}

function extractMessageEmojis(message) {
  if (!message) return [];
  const out = [];
  const seen = new Set();
  const add = function (item) {
    if (!item || !item.id || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };
  const addAsset = function (a) {
    add({
      id: a.id,
      name: sanitizeEmojiName(a.rawName || "emoji"),
      animated: a.animated,
      fromLink: true,
      linkExt: a.ext,
    });
  };

  const sources = messageSources(message);
  // Prefer native custom emoji tags and reactions before falling back to CDN links/embeds.
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    if (typeof src.content === "string") {
      const tagRe = /<(a)?:([a-zA-Z0-9_]{2,32})(?:~\d+)?:(\d+)>/g;
      let m;
      while ((m = tagRe.exec(src.content)) !== null) {
        add({ id: m[3], name: m[2], animated: m[1] === "a" });
      }
    }
    if (Array.isArray(src.reactions)) {
      for (let i = 0; i < src.reactions.length; i++) {
        const emoji = src.reactions[i] && src.reactions[i].emoji;
        if (emoji && emoji.id) {
          add({
            id: String(emoji.id),
            name: sanitizeEmojiName(emoji.name || "emoji"),
            animated: emoji.animated === true,
          });
        }
      }
    }
  }
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    if (typeof src.content === "string") collectCdnAssetsFromText(src.content, "emoji", addAsset);
    collectCdnAssetsFromEmbeds(src.embeds, "emoji", addAsset);
  }
  const media = extractMessageMedia(message);
  for (let i = 0; i < media.length; i++) add(media[i]);
  return out;
}

function extractMessageStickers(message) {
  if (!message) return [];
  const out = [];
  const seen = new Set();
  const add = function (s) {
    if (!s || !s.id) return;
    if (s.isMedia) {
      if (seen.has(s.id)) return;
      seen.add(s.id);
      out.push({
        isMedia: true,
        id: s.id,
        name: s.stickerName || s.name,
        format_type: STICKER_FORMAT.GIF,
        description: null,
        tags: undefined,
        candidates: s.candidates,
        hasVideoOnly: s.hasVideoOnly,
      });
      return;
    }
    const fmt = Number(s.format_type);
    if (fmt === STICKER_FORMAT.LOTTIE) return;
    if (fmt !== STICKER_FORMAT.PNG && fmt !== STICKER_FORMAT.APNG && fmt !== STICKER_FORMAT.GIF) return;
    const id = String(s.id);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: String(s.name || "sticker"),
      format_type: fmt,
      description: typeof s.description === "string" ? s.description : null,
      tags: typeof s.tags === "string" ? s.tags : undefined,
      fromLink: s.fromLink === true,
      linkExt: s.linkExt,
    });
  };
  const addAsset = function (a) {
    const fmt = a.ext === "gif"
      ? STICKER_FORMAT.GIF
      : a.ext === "apng" || a.animated
      ? STICKER_FORMAT.APNG
      : STICKER_FORMAT.PNG;
    add({
      id: a.id,
      name: sanitizeStickerName(a.rawName || "sticker"),
      format_type: fmt,
      description: null,
      tags: undefined,
      fromLink: true,
      linkExt: a.ext,
    });
  };

  const sources = messageSources(message);
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    if (Array.isArray(src.stickers)) for (let i = 0; i < src.stickers.length; i++) add(src.stickers[i]);
    if (Array.isArray(src.sticker_items)) for (let i = 0; i < src.sticker_items.length; i++) add(src.sticker_items[i]);
  }
  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    if (typeof src.content === "string") collectCdnAssetsFromText(src.content, "sticker", addAsset);
    collectCdnAssetsFromEmbeds(src.embeds, "sticker", addAsset);
  }
  const media = extractMessageMedia(message);
  for (let i = 0; i < media.length; i++) add(media[i]);
  return out;
}

function formatDiscordError(res, kind) {
  let code = null;
  let apiMessage = "";
  let retryAfter = null;
  try {
    const data = res.json();
    if (data && typeof data === "object") {
      if (typeof data.code === "number") code = data.code;
      if (typeof data.message === "string") apiMessage = data.message;
      if (typeof data.retry_after === "number") retryAfter = data.retry_after;
    }
  } catch {}

  if (code === 30008) return "No static emoji slots left in that server.";
  if (code === 30018) return "No animated emoji slots left in that server.";
  if (code === 30039) return "No sticker slots left in that server.";
  if (code === 50045) {
    return kind === "emoji"
      ? "Image exceeds Discord's 256 KiB emoji limit."
      : "File exceeds Discord's 512 KiB sticker limit.";
  }
  if (code === 50013 || res.status === 403) return "Missing Create/Manage Expressions permission in that server.";
  if (code === 10004) return "Destination server was not found.";
  if (code === 10060) return "Sticker was not found or has been deleted.";
  if (res.status === 429) {
    return retryAfter !== null
      ? "Rate limited by Discord. Try again in " + Math.ceil(retryAfter) + "s."
      : "Rate limited by Discord. Try again shortly.";
  }
  if (code === 50035 && apiMessage) return "Invalid upload payload: " + apiMessage;
  if (apiMessage) return apiMessage + " (HTTP " + res.status + ")";
  return "Discord returned HTTP " + res.status + ".";
}

async function fetchBytes(url) {
  try {
    const res = await phoenix.fetch(url, { method: "GET" });
    if (!res.ok) return { ok: false, error: "CDN returned HTTP " + res.status };
    const bytes = res.bytes();
    if (!bytes || bytes.length === 0) return { ok: false, error: "Downloaded file was empty" };
    return { ok: true, bytes, url };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

function sizesFrom(allSizes, start) {
  const out = allSizes.filter(function (s) { return s <= start; });
  return out.length > 0 ? out : allSizes.slice();
}

function emojiUrls(id, ext, sizes) {
  const urls = ["https://cdn.discordapp.com/emojis/" + id + "." + ext + "?quality=lossless"];
  for (let i = 0; i < sizes.length; i++) {
    urls.push("https://cdn.discordapp.com/emojis/" + id + "." + ext + "?size=" + sizes[i] + "&quality=lossless");
  }
  return urls;
}

async function downloadEmoji(emoji) {
  const wantAnim = emoji.animated && settings.preserveAnimated;
  const probeGif = Boolean(emoji.fromLink && !emoji.animated && emoji.linkExt === "webp" && settings.preserveAnimated);
  const sizes = sizesFrom(EMOJI_SIZES, Number(settings.emojiFallbackSize) || 128);
  const exts = wantAnim ? ["gif", "png"] : probeGif ? ["gif", "png"] : ["png"];

  let originalSize = null;
  let lastError = "Failed to download emoji image.";
  for (let e = 0; e < exts.length; e++) {
    const ext = exts[e];
    const urls = emojiUrls(emoji.id, ext, sizes);
    for (let i = 0; i < urls.length; i++) {
      const res = await fetchBytes(urls[i]);
      if (res.ok === false) {
        lastError = res.error;
        // If .gif is unsupported/missing on this ID, switch to .png immediately.
        if (i === 0 && ext === "gif" && e + 1 < exts.length) break;
        continue;
      }
      if (originalSize === null) originalSize = res.bytes.length;
      const format = detectImageFormat(res.bytes);
      if (!format) {
        lastError = "Unrecognized emoji image format.";
        continue;
      }
      if (format.mime !== "image/png" && format.mime !== "image/gif" && format.mime !== "image/jpeg") {
        lastError = "Unsupported emoji format: " + format.mime;
        continue;
      }
      if (res.bytes.length <= MAX_EMOJI_BYTES) {
        return { bytes: res.bytes, format, downgraded: i > 0, originalSize };
      }
      lastError = "Emoji exceeds 256 KiB (" + formatBytes(res.bytes.length) + ").";
    }
  }
  throw new Error(lastError);
}

function stickerUrls(id, ext, wantAnim) {
  const urls = ["https://cdn.discordapp.com/stickers/" + id + "." + ext];
  for (let i = 0; i < STICKER_SIZES.length; i++) {
    urls.push(
      "https://media.discordapp.net/stickers/" + id + "." + ext +
      "?size=" + STICKER_SIZES[i] + "&lossless=true" + (wantAnim ? "&animated=true" : "")
    );
  }
  return urls;
}

// Fetch raw cdn.discordapp.com first so Discord's media proxy doesn't strip APNG frames.
async function downloadSticker(sticker) {
  const isGif = sticker.format_type === STICKER_FORMAT.GIF;
  const isApng = sticker.format_type === STICKER_FORMAT.APNG;
  const primaryExt = isGif ? "gif" : "png";
  const wantAnim = (isGif || isApng) && settings.preserveAnimated;
  const exts = sticker.fromLink ? [primaryExt, primaryExt === "gif" ? "png" : "gif"] : [primaryExt];

  let originalSize = null;
  let lastError = "Failed to download sticker image.";
  let staticFallback = null;

  for (let e = 0; e < exts.length; e++) {
    const ext = exts[e];
    const urls = stickerUrls(sticker.id, ext, wantAnim || ext === "gif");
    let gotAnyBytes = false;
    for (let i = 0; i < urls.length; i++) {
      const res = await fetchBytes(urls[i]);
      if (res.ok === false) {
        lastError = res.error;
        continue;
      }
      gotAnyBytes = true;
      if (originalSize === null) originalSize = res.bytes.length;
      const format = detectImageFormat(res.bytes);
      if (!format) {
        lastError = "Unrecognized sticker image format.";
        continue;
      }
      if (format.mime !== "image/png" && format.mime !== "image/gif") {
        lastError = "Unsupported sticker format: " + format.mime;
        continue;
      }
      if (res.bytes.length > MAX_STICKER_BYTES) {
        lastError = "Sticker exceeds 512 KiB (" + formatBytes(res.bytes.length) + ").";
        continue;
      }
      if (!wantAnim || format.animated) {
        return { bytes: res.bytes, format, animationLost: false, resized: i > 0, originalSize };
      }
      if (!staticFallback) {
        staticFallback = { bytes: res.bytes, format, resized: i > 0 };
      }
    }
    if (gotAnyBytes) break;
  }

  if (staticFallback) {
    return { bytes: staticFallback.bytes, format: staticFallback.format, animationLost: true, resized: staticFallback.resized, originalSize };
  }
  throw new Error(lastError);
}

async function downloadMedia(item, maxBytes, isSticker) {
  if (!item.candidates || item.candidates.length === 0) {
    throw new Error(
      item.hasVideoOnly
        ? "This GIF embed only provides a video (MP4/WebM), not a GIF file."
        : "No downloadable image URL found in this embed."
    );
  }

  let staticFallback = null;
  let lastError = "Failed to download embedded GIF.";
  let oversizedBytes = null;
  let unsupportedMime = null;

  for (let i = 0; i < item.candidates.length; i++) {
    const res = await fetchBytes(item.candidates[i]);
    if (res.ok === false) {
      lastError = res.error;
      continue;
    }
    const format = detectImageFormat(res.bytes);
    if (!format) {
      lastError = "Unrecognized image format.";
      continue;
    }
    const allowed = isSticker
      ? format.mime === "image/png" || format.mime === "image/gif"
      : format.mime === "image/png" || format.mime === "image/gif" || format.mime === "image/jpeg";
    if (!allowed) {
      unsupportedMime = format.mime;
      continue;
    }
    if (res.bytes.length > maxBytes) {
      if (oversizedBytes === null || res.bytes.length < oversizedBytes) oversizedBytes = res.bytes.length;
      continue;
    }
    if (format.animated || !settings.preserveAnimated) {
      return {
        bytes: res.bytes,
        format,
        downgraded: false,
        resized: false,
        animationLost: false,
        staticOnly: false,
        hasVideoOnly: item.hasVideoOnly,
        originalSize: res.bytes.length,
      };
    }
    if (!staticFallback) {
      staticFallback = { bytes: res.bytes, format, originalSize: res.bytes.length };
    }
  }

  if (staticFallback) {
    return {
      bytes: staticFallback.bytes,
      format: staticFallback.format,
      downgraded: false,
      resized: false,
      animationLost: false,
      staticOnly: true,
      hasVideoOnly: item.hasVideoOnly,
      originalSize: staticFallback.originalSize,
    };
  }
  if (oversizedBytes !== null) {
    throw new Error(
      "Embedded GIF exceeds " + formatBytes(maxBytes) + " (" + formatBytes(oversizedBytes) + ")."
    );
  }
  if (unsupportedMime) {
    throw new Error(
      "This embed only provides " + unsupportedMime + ", which Discord does not accept for " +
      (isSticker ? "stickers." : "emojis.")
    );
  }
  throw new Error(lastError);
}

async function fetchStickerMeta(sticker) {
  try {
    const res = await phoenix.discord.get("/stickers/" + sticker.id);
    if (!res.ok) return sticker;
    const full = res.json();
    if (!full || !full.id) return sticker;
    return {
      id: String(full.id),
      name: full.name || sticker.name,
      format_type: Number(full.format_type || sticker.format_type),
      description: typeof full.description === "string" ? full.description : sticker.description,
      tags: typeof full.tags === "string" ? full.tags : sticker.tags,
      fromLink: false,
    };
  } catch (err) {
    phoenix.log.warn("[expression-cloner] GET /stickers/" + sticker.id + ":", errMsg(err));
    return sticker;
  }
}

async function fetchEligibleGuilds() {
  const res = await phoenix.discord.get("/users/@me/guilds");
  if (!res.ok) throw new Error(formatDiscordError(res, "emoji"));
  const guilds = res.json();
  if (!Array.isArray(guilds)) throw new Error("Unexpected response while loading servers.");

  const eligible = [];
  for (let i = 0; i < guilds.length; i++) {
    const g = guilds[i];
    if (!g || !g.id) continue;
    const owner = g.owner === true;
    const perms = g.permissions !== undefined && g.permissions !== null ? String(g.permissions) : "0";
    if (!canCreateExpressions(owner, perms)) continue;
    eligible.push({
      id: String(g.id),
      name: String(g.name || g.id),
      icon: typeof g.icon === "string" && g.icon ? g.icon : null,
      owner,
      permissions: perms,
    });
  }

  const preferred = (settings.preferredGuildId || "").trim();
  const lastUsed = String(phoenix.storage.get(STORAGE_LAST_GUILD) || "").trim();
  eligible.sort(function (a, b) {
    const ar = a.id === preferred ? 0 : a.id === lastUsed ? 1 : 2;
    const br = b.id === preferred ? 0 : b.id === lastUsed ? 1 : 2;
    return ar !== br ? ar - br : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return eligible;
}

async function fetchGuildState(guildId, fallbackName) {
  const res = await phoenix.discord.get("/guilds/" + guildId);
  if (!res.ok) throw new Error(formatDiscordError(res, "emoji"));
  const guild = res.json() || {};

  let emojis = Array.isArray(guild.emojis) ? guild.emojis : null;
  if (!emojis) {
    const er = await phoenix.discord.get("/guilds/" + guildId + "/emojis");
    if (!er.ok) throw new Error(formatDiscordError(er, "emoji"));
    const parsed = er.json();
    emojis = Array.isArray(parsed) ? parsed : [];
  }

  let stickers = Array.isArray(guild.stickers) ? guild.stickers : null;
  if (!stickers) {
    const sr = await phoenix.discord.get("/guilds/" + guildId + "/stickers");
    if (!sr.ok) throw new Error(formatDiscordError(sr, "sticker"));
    const parsed = sr.json();
    stickers = Array.isArray(parsed) ? parsed : [];
  }

  const slots = computeSlots(guild, emojis, stickers);
  const emojiNames = new Set();
  for (let i = 0; i < emojis.length; i++) {
    if (emojis[i] && emojis[i].name) emojiNames.add(String(emojis[i].name).toLowerCase());
  }
  const stickerNames = new Set();
  for (let i = 0; i < stickers.length; i++) {
    if (stickers[i] && stickers[i].name) stickerNames.add(String(stickers[i].name).toLowerCase());
  }

  const name = String(guild.name || fallbackName || guildId);
  slotCache.set(guildId, {
    at: Date.now(),
    emojiStaticFree: slots.emojiStaticFree,
    emojiAnimFree: slots.emojiAnimFree,
    stickerFree: slots.stickerFree,
  });

  return { guildId, guildName: name, slots, emojiNames, stickerNames };
}

function slotBadge(guildId, slotKind) {
  const c = slotCache.get(guildId);
  if (!c || Date.now() - c.at > SLOT_CACHE_TTL_MS) return "";
  const free = slotKind === "sticker" ? c.stickerFree : slotKind === "animated-emoji" ? c.emojiAnimFree : c.emojiStaticFree;
  return free > 0 ? " (" + free + " free)" : " (FULL)";
}

function guildIconUrl(guild) {
  if (!guild || !guild.icon) return null;
  const ext = guild.icon.indexOf("a_") === 0 ? "gif" : "png";
  return "https://cdn.discordapp.com/icons/" + guild.id + "/" + guild.icon + "." + ext + "?size=64";
}

function guildInitials(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2);
  return (words[0][0] || "") + (words[1][0] || "");
}

function slotBadgeInfo(guildId, slotKind) {
  const c = slotCache.get(guildId);
  if (!c || Date.now() - c.at > SLOT_CACHE_TTL_MS) return null;
  const free = slotKind === "sticker" ? c.stickerFree : slotKind === "animated-emoji" ? c.emojiAnimFree : c.emojiStaticFree;
  return free > 0 ? { text: free + " free", full: false } : { text: "FULL", full: true };
}

function pickGuildAndroidSheet(guilds, title, slotKind, preferred, lastUsed) {
  return new Promise(function (resolve) {
    let settled = false;
    let sheet = null;

    function finish(result, close) {
      if (settled) return;
      settled = true;
      activeClose = null;
      if (close && sheet) {
        try { sheet(); } catch {}
      }
      sheet = null;
      resolve(result);
    }

    const rows = [];
    for (let i = 0; i < guilds.length; i++) {
      const g = guilds[i];
      if (i > 0) {
        rows.push({
          kind: "view",
          props: { width: "fill", height: 1, background: 0x1FFFFFFF },
        });
      }
      const iconUrl = guildIconUrl(g);
      const star = g.id === preferred || g.id === lastUsed ? "★ " : "";
      const badge = slotBadgeInfo(g.id, slotKind);
      const avatar = {
        kind: "view",
        props: {
          width: 36,
          height: 36,
          radius: 18,
          clip: true,
          background: 0xFF383A40,
          align: "center",
          justify: "center",
        },
        children: [iconUrl
          ? {
              kind: "image",
              props: {
                uri: iconUrl,
                width: 36,
                height: 36,
                radius: 18,
                scale: "fit",
              },
            }
          : sheetLabel(guildInitials(g.name), 13, 600, 0xFFF6F6F7)],
      };

      const rowKids = [
        avatar,
        {
          kind: "view",
          props: { flex: 1, shrink: 1, justify: "center" },
          children: [{
            kind: "text",
            props: {
              text: star + g.name,
              color: 0xFFF6F6F7,
              fontSize: 15,
              fontWeight: 500,
              lineHeight: 20,
              maxLines: 1,
              ellipsize: "tail",
            },
          }],
        },
      ];
      if (badge) {
        rowKids.push(sheetLabel(badge.text, 12, 600, badge.full ? 0xFFDA373C : 0xFF23A55A));
      }

      rows.push({
        kind: "view",
        props: {
          direction: "row",
          width: "fill",
          align: "center",
          gap: 12,
          padding: [14, 10, 14, 10],
          role: "button",
          accessibilityLabel: star + g.name + (badge ? " (" + badge.text + ")" : ""),
        },
        children: rowKids,
        onPress: function () { finish(g, true); },
      });
    }

    const tree = {
      kind: "view",
      props: {
        direction: "column",
        width: "fill",
        align: "stretch",
        gap: 12,
        padding: [16, 12, 16, 20],
      },
      children: [
        sheetLabel(title, 18, 700, 0xFFF6F6F7),
        {
          kind: "view",
          props: {
            direction: "column",
            width: "fill",
            align: "stretch",
            background: 0xFF2B2D31,
            radius: 14,
            clip: true,
          },
          children: rows,
        },
      ],
    };

    try {
      sheet = phoenix.ui.openSheet(tree, {
        onDismiss() { finish(null, false); },
      });
      if (!sheet) {
        finish("fallback", false);
        return;
      }
      activeClose = function () { finish(null, true); };
    } catch (err) {
      phoenix.log.warn("[expression-cloner] guild picker openSheet:", errMsg(err));
      finish("fallback", true);
    }
  });
}

async function pickGuild(guilds, title, slotKind) {
  const preferred = (settings.preferredGuildId || "").trim();
  const lastUsed = String(phoenix.storage.get(STORAGE_LAST_GUILD) || "").trim();
  if (isMobile() && typeof phoenix.ui.openSheet === "function") {
    const picked = await pickGuildAndroidSheet(guilds, title, slotKind, preferred, lastUsed);
    if (picked !== "fallback") return picked;
  }
  const options = guilds.map(function (g) {
    const star = g.id === preferred || g.id === lastUsed ? "★ " : "";
    return { label: star + g.name + slotBadge(g.id, slotKind) };
  });
  const idx = await phoenix.ui.choose({ title, options });
  return typeof idx === "number" && idx >= 0 && idx < guilds.length ? guilds[idx] : null;
}

// Desktop uses showFloatingPanel so onClose() clears isBusy when closed with the window X button.
function confirmDesktop(opts) {
  return new Promise(function (resolve) {
    let settled = false;
    let draft = opts.initialName;
    let handle = null;

    function finish(result, close) {
      if (settled) return;
      settled = true;
      activeClose = null;
      if (close && handle) {
        try { handle.close(); } catch {}
      }
      resolve(result);
    }

    const sections = [
      { type: "text", title: "Details", text: opts.summaryLines.join("\n") },
      {
        type: "field",
        title: opts.isSticker ? "Sticker name" : "Emoji name",
        description: opts.isSticker ? "2–30 characters." : "2–32 letters, digits, or underscores.",
        value: draft,
        onInput(val) { draft = val; },
      },
    ];

    if (opts.hasPrefixOption && opts.prefixName !== opts.initialName) {
      sections.push({
        type: "buttons",
        title: "Quick name",
        buttons: [{
          label: "Use " + (opts.isSticker ? opts.prefixName : ":" + opts.prefixName + ":"),
          onPress() { finish({ action: "confirm", name: opts.prefixName }, true); },
        }],
      });
    }

    sections.push({
      type: "buttons",
      buttons: [
        {
          label: "Clone",
          primary: true,
          onPress() {
            const candidate = opts.isSticker ? draft.trim() : draft;
            const err = opts.isSticker ? validateStickerName(candidate) : validateEmojiName(candidate);
            if (err) {
              toast(err);
              return;
            }
            finish({ action: "confirm", name: candidate }, true);
          },
        },
        { label: "Change server", onPress() { finish({ action: "change-guild" }, true); } },
        { label: "Cancel", danger: true, onPress() { finish({ action: "cancel" }, true); } },
      ],
    });

    try {
      handle = phoenix.ui.showFloatingPanel({
        title: opts.title,
        sections,
        width: 380,
        minimizable: false,
        closable: true,
        dismissOnOutsidePress: false,
        onClose() { finish({ action: "cancel" }, false); },
      });
      if (!handle || !handle.id || handle.setHeader(null) === false) {
        finish({ action: "fallback" }, false);
        return;
      }
      activeClose = function () { finish({ action: "cancel" }, true); };
    } catch (err) {
      phoenix.log.warn("[expression-cloner] showFloatingPanel:", errMsg(err));
      finish({ action: "fallback" }, false);
    }
  });
}

const NAME_INPUT_AID = "moonbird-expression-name-input";
const MOBILE_FIRST_NODE_ID = 0x58000000;

function eventText(payload) {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && typeof payload.text === "string") return payload.text;
  return null;
}

function sheetLabel(text, size, weight, color) {
  return {
    kind: "text",
    props: {
      text: String(text),
      color,
      fontSize: size,
      fontWeight: weight,
      lineHeight: size + 6,
    },
  };
}

function sheetButton(label, bg, onPress) {
  return {
    kind: "view",
    props: {
      background: bg,
      radius: 10,
      padding: [14, 10, 14, 10],
      align: "center",
      justify: "center",
      role: "button",
      accessibilityLabel: label,
    },
    children: [sheetLabel(label, 14, 600, 0xFFF6F6F7)],
    onPress,
  };
}

// Uses openSheet + onEvent(changeText/submit) so Android users can rename in place.
// emit_seen doesn't register mounted accessibilityIds in mirror, so match node >= 0x58000000 too.
function confirmAndroidSheet(opts) {
  return new Promise(function (resolve) {
    let settled = false;
    let draft = opts.initialName;
    let sheet = null;
    let offChange = null;
    let offSubmit = null;

    function finish(result, close) {
      if (settled) return;
      settled = true;
      activeClose = null;
      if (offChange) {
        try { offChange(); } catch {}
        offChange = null;
      }
      if (offSubmit) {
        try { offSubmit(); } catch {}
        offSubmit = null;
      }
      if (close && sheet) {
        try { sheet(); } catch {}
      }
      sheet = null;
      resolve(result);
    }

    function matchesInput(ev) {
      if (!ev) return false;
      if (ev.accessibilityId === NAME_INPUT_AID) return true;
      return !ev.accessibilityId && typeof ev.node === "number" && ev.node >= MOBILE_FIRST_NODE_ID;
    }

    function buildTree(errorText) {
      const rules = opts.isSticker ? "2–30 characters." : "2–32 letters, digits, or underscores.";
      const kids = [
        sheetLabel(opts.title, 18, 700, 0xFFF6F6F7),
        sheetLabel(opts.summaryLines.join("\n"), 13, 400, 0xFF949BA4),
        sheetLabel(opts.isSticker ? "Sticker name" : "Emoji name", 13, 600, 0xFFF6F6F7),
        {
          kind: "view",
          props: {
            width: "fill",
            background: 0xFF1E1F22,
            borderColor: errorText ? 0xFFDA373C : 0x33F6F6F7,
            borderWidth: 1,
            radius: 10,
            padding: [12, 10, 12, 10],
          },
          children: [{
            kind: "input",
            props: {
              accessibilityId: NAME_INPUT_AID,
              width: "fill",
              value: draft,
              placeholder: opts.isSticker ? "Sticker name" : "emoji_name",
              color: 0xFFF6F6F7,
              placeholderColor: 0xFF949BA4,
              fontSize: 15,
              returnKey: "done",
              on: ["changeText", "submit"],
            },
          }],
        },
        sheetLabel(errorText || rules, 12, errorText ? 500 : 400, errorText ? 0xFFDA373C : 0xFF949BA4),
      ];

      if (opts.hasPrefixOption && opts.prefixName !== opts.initialName) {
        const prefixLabel = "Use " + (opts.isSticker ? opts.prefixName : ":" + opts.prefixName + ":");
        kids.push({
          kind: "view",
          props: { direction: "row", width: "fill", align: "center", gap: 8 },
          children: [sheetButton(prefixLabel, 0xFF383A40, function () {
            finish({ action: "confirm", name: opts.prefixName }, true);
          })],
        });
      }

      kids.push({
        kind: "view",
        props: { direction: "row", width: "fill", justify: "end", align: "center", gap: 8 },
        children: [
          sheetButton("Cancel", 0xFF4E5058, function () {
            finish({ action: "cancel" }, true);
          }),
          sheetButton("Change server", 0xFF4E5058, function () {
            finish({ action: "change-guild" }, true);
          }),
          sheetButton("Clone", 0xFF5865F2, submitDraft),
        ],
      });

      return {
        kind: "view",
        props: {
          direction: "column",
          width: "fill",
          align: "stretch",
          gap: 10,
          padding: [16, 12, 16, 20],
        },
        children: kids,
      };
    }

    function submitDraft() {
      const candidate = opts.isSticker ? draft.trim() : draft;
      const err = opts.isSticker ? validateStickerName(candidate) : validateEmojiName(candidate);
      if (err) {
        if (sheet && typeof sheet.update === "function") {
          try { sheet.update(buildTree(err)); } catch {}
        }
        toast(err);
        return;
      }
      finish({ action: "confirm", name: candidate }, true);
    }

    try {
      offChange = phoenix.ui.onEvent("changeText", function (ev) {
        if (!matchesInput(ev)) return;
        const text = eventText(ev.payload);
        if (text !== null) draft = text;
      });
      offSubmit = phoenix.ui.onEvent("submit", function (ev) {
        if (!matchesInput(ev)) return;
        const text = eventText(ev.payload);
        if (text !== null) draft = text;
        submitDraft();
      });
      sheet = phoenix.ui.openSheet(buildTree(""), {
        onDismiss() {
          finish({ action: "cancel" }, false);
        },
      });
      if (!sheet) {
        finish({ action: "fallback" }, false);
        return;
      }
      activeClose = function () {
        finish({ action: "cancel" }, true);
      };
    } catch (err) {
      phoenix.log.warn("[expression-cloner] openSheet:", errMsg(err));
      finish({ action: "fallback" }, true);
    }
  });
}

async function confirmName(opts) {
  const show = function (n) { return opts.isSticker ? '"' + n + '"' : ":" + n + ":"; };
  const summaryLines = [
    "Server: " + opts.guildName,
    "Slots: " + opts.slotSummary,
    "Format: " + opts.formatLabel + " (" + formatBytes(opts.byteSize) + " / " + formatBytes(opts.maxBytes) + ")",
  ];
  if (opts.extraNote) summaryLines.push(opts.extraNote);
  const title = opts.isSticker ? "Confirm Sticker Clone" : "Confirm Emoji Clone";
  const hasPrefixOption = Boolean(opts.prefixedName && opts.prefixedName !== opts.candidateName);

  if (
    isMobile() &&
    typeof phoenix.ui.openSheet === "function" &&
    typeof phoenix.ui.onEvent === "function"
  ) {
    const res = await confirmAndroidSheet({
      title,
      initialName: opts.candidateName,
      isSticker: opts.isSticker,
      summaryLines,
      hasPrefixOption,
      prefixName: opts.prefixedName || opts.candidateName,
    });
    if (res.action !== "fallback") return res;
  } else if (!isMobile() && typeof phoenix.ui.showFloatingPanel === "function") {
    const res = await confirmDesktop({
      title,
      initialName: opts.candidateName,
      isSticker: opts.isSticker,
      summaryLines,
      hasPrefixOption,
      prefixName: opts.prefixedName || opts.candidateName,
    });
    if (res.action !== "fallback") return res;
  }

  // Fallback for iOS or builds without openSheet/showFloatingPanel.
  const choices = [{ label: "Clone as " + show(opts.candidateName), result: { action: "confirm", name: opts.candidateName } }];
  if (hasPrefixOption) {
    choices.push({ label: "Clone with prefix as " + show(opts.prefixedName), result: { action: "confirm", name: opts.prefixedName } });
  }
  if (opts.customName && opts.customName !== opts.candidateName && opts.customName !== opts.prefixedName) {
    choices.push({ label: "Clone with Settings name " + show(opts.customName), result: { action: "confirm", name: opts.customName } });
  }
  choices.push({ label: "Change destination server", result: { action: "change-guild" } });
  choices.push({ label: "Cancel", danger: true, result: { action: "cancel" } });

  const idx = await phoenix.ui.choose({
    title,
    message: summaryLines.join("\n") + '\n\nTip: set "Custom name override" in plugin settings to use another name here.',
    options: choices.map(function (c) {
      return c.danger ? { label: c.label, danger: true } : { label: c.label };
    }),
  });
  return typeof idx === "number" && idx >= 0 && idx < choices.length ? choices[idx].result : { action: "cancel" };
}

async function pickEmoji(emojis) {
  if (emojis.length === 1) return emojis[0];
  const idx = await phoenix.ui.choose({
    title: "Which emoji do you want to clone?",
    options: emojis.map(function (e) { return { label: ":" + e.name + ":" + (e.animated ? " (GIF)" : " (PNG)") }; }),
  });
  return typeof idx === "number" && idx >= 0 && idx < emojis.length ? emojis[idx] : null;
}

async function pickSticker(stickers) {
  if (stickers.length === 1) return stickers[0];
  const idx = await phoenix.ui.choose({
    title: "Which sticker do you want to clone?",
    options: stickers.map(function (s) {
      const tag = s.format_type === STICKER_FORMAT.GIF ? "GIF" : s.format_type === STICKER_FORMAT.APNG ? "APNG" : "PNG";
      return { label: s.name + " (" + tag + ")" };
    }),
  });
  return typeof idx === "number" && idx >= 0 && idx < stickers.length ? stickers[idx] : null;
}

async function cloneEmoji(ctx) {
  const emojis = extractMessageEmojis(ctx.message);
  if (emojis.length === 0) {
    toast("No custom emojis found in this message.");
    return;
  }
  const chosen = await pickEmoji(emojis);
  if (!chosen) return;

  toast("Downloading :" + chosen.name + ":…");
  const asset = chosen.isMedia
    ? await downloadMedia(chosen, MAX_EMOJI_BYTES, false)
    : await downloadEmoji(chosen);
  const slotKind = asset.format.animated ? "animated-emoji" : "static-emoji";

  const guilds = await fetchEligibleGuilds();
  if (guilds.length === 0) {
    notify("Cannot Clone Emoji", "You don't have Create/Manage Expressions permission in any server.", true);
    return;
  }

  while (true) {
    const guild = await pickGuild(guilds, "Clone emoji to which server?", slotKind);
    if (!guild) return;

    const state = await fetchGuildState(guild.id, guild.name);
    const free = asset.format.animated ? state.slots.emojiAnimFree : state.slots.emojiStaticFree;
    const used = asset.format.animated ? state.slots.animUsed : state.slots.staticUsed;
    const kindLabel = asset.format.animated ? "animated" : "static";

    if (free <= 0) {
      const retry = await phoenix.ui.choose({
        title: "Server Is Full",
        message: state.guildName + " has 0 free " + kindLabel + " emoji slots (" + used + "/" + state.slots.emojiLimit + "). Pick another server?",
        options: [{ label: "Pick another server" }, { label: "Cancel", danger: true }],
      });
      if (retry === 0) continue;
      return;
    }

    const clean = sanitizeEmojiName(chosen.name);
    const baseName = uniqueName(clean, state.emojiNames, false);
    const prefix = (settings.namePrefix || "").trim();
    const prefixedName = prefix ? uniqueName(sanitizeEmojiName(chosen.name, prefix), state.emojiNames, false) : null;
    const rawCustom = (settings.customNextName || "").trim();
    const customName = rawCustom && !validateEmojiName(sanitizeEmojiName(rawCustom)) ? sanitizeEmojiName(rawCustom) : null;

    const notes = [];
    if (baseName !== clean) notes.push("Note: renamed to avoid conflict with an existing emoji.");
    if (asset.staticOnly) {
      notes.push(
        asset.hasVideoOnly
          ? "Warning: only a static preview was available (source embed uses video/MP4)."
          : "Warning: only a static image was available from this link."
      );
    } else if (asset.downgraded && asset.originalSize !== null) {
      notes.push("Resized from " + formatBytes(asset.originalSize) + " to fit 256 KiB.");
    }

    const conf = await confirmName({
      isSticker: false,
      candidateName: baseName,
      prefixedName,
      customName,
      guildName: state.guildName,
      slotSummary: used + "/" + state.slots.emojiLimit + " " + kindLabel + " (" + free + " free)",
      formatLabel: asset.format.label,
      byteSize: asset.bytes.length,
      maxBytes: MAX_EMOJI_BYTES,
      extraNote: notes.length ? notes.join("\n") : undefined,
    });

    if (conf.action === "change-guild") continue;
    if (conf.action !== "confirm") return;

    const nameErr = validateEmojiName(conf.name);
    if (nameErr) {
      toast(nameErr);
      return;
    }

    const uploadRes = await phoenix.discord.post("/guilds/" + state.guildId + "/emojis", {
      name: conf.name,
      image: "data:" + asset.format.mime + ";base64," + encodeBase64(asset.bytes),
    });

    if (!uploadRes.ok) {
      const msg = formatDiscordError(uploadRes, "emoji");
      phoenix.log.warn("[expression-cloner] emoji upload failed (" + uploadRes.status + "):", msg);
      notify("Emoji Clone Failed", msg, true);
      return;
    }

    phoenix.storage.set(STORAGE_LAST_GUILD, state.guildId);
    slotCache.delete(state.guildId);
    notify("Emoji Cloned", "Added :" + conf.name + ": to " + state.guildName + " (" + asset.format.label + ").", false);
    return;
  }
}

async function cloneSticker(ctx) {
  const stickers = extractMessageStickers(ctx.message);
  if (stickers.length === 0) {
    toast("No cloneable stickers found in this message.");
    return;
  }
  const picked = await pickSticker(stickers);
  if (!picked) return;

  toast('Downloading sticker "' + picked.name + '"…');
  const meta = picked.isMedia ? picked : await fetchStickerMeta(picked);
  if (meta.format_type === STICKER_FORMAT.LOTTIE) {
    notify("Cannot Clone Sticker", "Lottie stickers cannot be cloned.", true);
    return;
  }
  const asset = picked.isMedia
    ? await downloadMedia(picked, MAX_STICKER_BYTES, true)
    : await downloadSticker(meta);

  const guilds = await fetchEligibleGuilds();
  if (guilds.length === 0) {
    notify("Cannot Clone Sticker", "You don't have Create/Manage Expressions permission in any server.", true);
    return;
  }

  while (true) {
    const guild = await pickGuild(guilds, "Clone sticker to which server?", "sticker");
    if (!guild) return;

    const state = await fetchGuildState(guild.id, guild.name);
    if (state.slots.stickerFree <= 0) {
      const retry = await phoenix.ui.choose({
        title: "Server Is Full",
        message: state.guildName + " has 0 free sticker slots (" + state.slots.stickerUsed + "/" + state.slots.stickerLimit + "). Pick another server?",
        options: [{ label: "Pick another server" }, { label: "Cancel", danger: true }],
      });
      if (retry === 0) continue;
      return;
    }

    const clean = sanitizeStickerName(meta.name);
    const baseName = uniqueName(clean, state.stickerNames, true);
    const prefix = (settings.namePrefix || "").trim();
    const prefixedName = prefix ? uniqueName(sanitizeStickerName(meta.name, prefix), state.stickerNames, true) : null;
    const rawCustom = (settings.customNextName || "").trim();
    const customName = rawCustom ? sanitizeStickerName(rawCustom) : null;

    const notes = [];
    if (baseName !== clean) notes.push("Note: renamed to avoid conflict with an existing sticker.");
    if (asset.staticOnly) {
      notes.push(
        asset.hasVideoOnly
          ? "Warning: only a static preview was available (source embed uses video/MP4)."
          : "Warning: only a static image was available from this link."
      );
    } else if (asset.animationLost) {
      notes.push("Warning: Discord returned a static PNG when resizing to fit 512 KiB.");
    } else if (asset.resized && asset.originalSize !== null) {
      notes.push("Resized from " + formatBytes(asset.originalSize) + " to fit 512 KiB.");
    }

    const conf = await confirmName({
      isSticker: true,
      candidateName: baseName,
      prefixedName,
      customName,
      guildName: state.guildName,
      slotSummary: state.slots.stickerUsed + "/" + state.slots.stickerLimit + " (" + state.slots.stickerFree + " free)",
      formatLabel: asset.format.label,
      byteSize: asset.bytes.length,
      maxBytes: MAX_STICKER_BYTES,
      extraNote: notes.length ? notes.join("\n") : undefined,
    });

    if (conf.action === "change-guild") continue;
    if (conf.action !== "confirm") return;

    const finalName = conf.name.trim();
    const nameErr = validateStickerName(finalName);
    if (nameErr) {
      toast(nameErr);
      return;
    }

    const fallbackTags = (settings.defaultStickerTags || "👻").trim() || "👻";
    const tags = (meta.tags && meta.tags.trim() ? meta.tags.trim() : fallbackTags).slice(0, MAX_STICKER_TAGS);
    const description = (meta.description || "").slice(0, MAX_STICKER_DESC);
    const multipart = buildMultipart(
      [
        { name: "name", value: finalName },
        { name: "description", value: description },
        { name: "tags", value: tags },
      ],
      { name: "file", filename: "sticker." + asset.format.ext, contentType: asset.format.mime, bytes: asset.bytes }
    );

    const uploadRes = await phoenix.discord.post("/guilds/" + state.guildId + "/stickers", multipart.body, {
      headers: { "Content-Type": multipart.contentType },
    });

    if (!uploadRes.ok) {
      const msg = formatDiscordError(uploadRes, "sticker");
      phoenix.log.warn("[expression-cloner] sticker upload failed (" + uploadRes.status + "):", msg);
      notify("Sticker Clone Failed", msg, true);
      return;
    }

    phoenix.storage.set(STORAGE_LAST_GUILD, state.guildId);
    slotCache.delete(state.guildId);
    notify("Sticker Cloned", 'Added "' + finalName + '" to ' + state.guildName + " (" + asset.format.label + ").", false);
    return;
  }
}

function runExclusive(kind, ctx) {
  if (isBusy) {
    toast("Already cloning an expression, please wait…");
    return;
  }
  isBusy = true;
  (kind === "emoji" ? cloneEmoji(ctx) : cloneSticker(ctx))
    .catch(function (err) {
      const msg = errMsg(err);
      phoenix.log.warn("[expression-cloner] " + kind + ":", msg);
      notify(kind === "emoji" ? "Emoji Clone Failed" : "Sticker Clone Failed", msg, true);
    })
    .finally(function () {
      isBusy = false;
    });
}

const removeEmojiAction = phoenix.ui.addMessageAction({
  label: "Clone Emoji",
  visible(ctx) {
    return settings.showEmojiAction && extractMessageEmojis(ctx.message).length > 0;
  },
  onPress(ctx) {
    runExclusive("emoji", ctx);
  },
});

const removeStickerAction = phoenix.ui.addMessageAction({
  label: "Clone Sticker",
  visible(ctx) {
    return settings.showStickerAction && extractMessageStickers(ctx.message).length > 0;
  },
  onPress(ctx) {
    runExclusive("sticker", ctx);
  },
});

phoenix.onUnload(function () {
  if (activeClose) {
    const close = activeClose;
    activeClose = null;
    try { close(); } catch {}
  }
  isBusy = false;
  slotCache.clear();
  try { removeEmojiAction(); } catch {}
  try { removeStickerAction(); } catch {}
});

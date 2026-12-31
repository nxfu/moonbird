# expression-cloner

Clone custom emojis and stickers from message long-press menus into a server you manage, preserving original animated GIF and APNG files when they fit Discord's limits.

- **Permissions:** `discord`, `http`, `hooks`
- **Targets:** Android-first (`openSheet` + `onEvent` inline name editor), with desktop support (`showFloatingPanel`), falling back to `choose` when unavailable.

## Install

Paste the raw file URL into **Settings → Sunbird → Plugins** (or add the repo `plugins.json` under **Repositories**):

```
https://raw.githubusercontent.com/nxfu/moonbird/main/plugins/expression-cloner/expression-cloner.js
```

## Notes

- Conditional `Clone Emoji` and `Clone Sticker` actions are added to the message long-press menu (`phoenix.ui.addMessageAction`).
- Detects native emoji/sticker items, Discord CDN/media/embed/proxy links, reactions, forwarded messages, `gifv` embeds (Klipy, Tenor, Giphy, etc.), direct `.gif` links/embeds, and `.gif` attachments (controlled by the `Clone embedded GIFs` setting).
- For `gifv` embeds, Discord sometimes only exposes an MP4/WebM video and a static PNG/WebP thumbnail rather than a downloadable `.gif`; Discord's emoji/sticker APIs reject MP4/WebM/WebP and there is no in-plugin video-to-GIF transcoder. Oversized GIFs (>256 KiB for emojis / >512 KiB for stickers) and static-only previews are reported clearly.
- Individual sticker / expression-picker context menus are not exposed by current Sunbird builds.
- Lottie stickers (`format_type === 3`) are excluded.
- On Android, the server picker opens a native bottom sheet (`phoenix.ui.openSheet`) showing server icons (with initials fallback), stars for preferred/last-used servers, and cached slot badges, falling back to `choose` when unavailable.
- On Android, name confirmation opens a native bottom sheet (`phoenix.ui.openSheet`) with an inline text input powered by `phoenix.ui.onEvent("changeText" | "submit")` (`hooks` permission). Inline validation errors redraw the sheet without discarding the typed name.
- On iOS or older runtimes without `openSheet` / `showFloatingPanel`, it falls back to the native `choose` sheet with optional `Name prefix` and `Custom name override` settings.

## Tests

```bash
node --test expression-cloner.test.cjs
```

Tests run in a mocked Node.js `vm` sandbox without Web APIs missing in QuickJS. Live uploads and Android `openSheet` `EditText` focus/typing/keyboard submit behavior still require testing in Discord Phoenix itself.

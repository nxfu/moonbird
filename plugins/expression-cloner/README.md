# expression-cloner

Clone custom emojis and stickers from message long-press menus into a server you manage, preserving original animated GIF and APNG files when they fit Discord's limits.

- **Permissions:** `discord`, `http`
- **Targets:** Android-first, with desktop support (`showFloatingPanel` editable name prompt, fallback to `choose`).

## Install

Paste the raw file URL into **Settings → Sunbird → Plugins** (or add the repo `plugins.json` under **Repositories**):

```
https://raw.githubusercontent.com/nxfu/moonbird/main/plugins/expression-cloner/expression-cloner.js
```

## Notes

- Conditional `Clone Emoji` and `Clone Sticker` actions are added to the message long-press menu (`phoenix.ui.addMessageAction`).
- Individual sticker / expression-picker context menus are not exposed by current Sunbird builds.
- Lottie stickers (`format_type === 3`) are excluded.
- On Android/iOS, Sunbird has no inline text-input dialog for JS plugins, so name confirmation uses the native `choose` sheet with optional `Name prefix` and `Custom name override` settings.

## Tests

```bash
node --test expression-cloner.test.cjs
```

Tests run in a mocked Node.js `vm` sandbox without Web APIs missing in QuickJS. Live uploads on Android/Desktop Discord Phoenix require testing in the client itself.

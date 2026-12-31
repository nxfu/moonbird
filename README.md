# moonbird

Personal collection of standalone plugins for [Sunbird](https://github.com/sunbird-tools/sunbird) (Discord Phoenix).

## Add Repository in Sunbird

Add this index URL in **Settings → Sunbird → Repositories** (or install individual plugin URLs from **Plugins → + URL**):

```
https://raw.githubusercontent.com/nxfu/moonbird/main/plugins.json
```

## Plugins

| Plugin | Description | Permissions | File |
| --- | --- | --- | --- |
| [`expression-cloner`](./plugins/expression-cloner) | Clone custom emojis and stickers (preserving animated GIF/APNG) from message menus | `discord`, `http`, `hooks` | [`expression-cloner.js`](./plugins/expression-cloner/expression-cloner.js) |

## Structure

```
moonbird/
├── plugins.json
└── plugins/
    └── <plugin-name>/
        ├── <plugin-name>.js
        ├── <plugin-name>.test.cjs
        └── README.md
```

## Adding a Plugin

1. Create `plugins/<name>/<name>.js` with Sunbird `// @description`, `// @version`, `// @author`, and `// @permissions` headers.
2. Add mocked tests in `plugins/<name>/<name>.test.cjs` if applicable.
3. Add an entry to `plugins.json` with its `raw.githubusercontent.com` URL and lowercase SHA-256 hash.

# Smart Attachment

The plugin id is `smart-attachment`.

## Development

```bash
npm install
npm run dev
just link /path/to/vault
just precommit
```

`just link` symlinks this repo to `<vault>/.obsidian/plugins/smart-attachment`, then enables it. The vault directory name is used as the Obsidian vault name.

`just precommit` points this clone at `.githooks`, so commits run Biome on staged files. Run it once per clone.

## Build

```bash
npm run build
```

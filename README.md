# Mixed Outline

Mixed Outline puts **Markdown headings and numbered lists in one navigable sidebar**. Click an entry to jump to the note, and use keyword colors to tell nested list levels apart.

[简体中文](README.zh-CN.md) · [Community Plugins](https://community.obsidian.md/plugins/mixed-outline) · [Latest release](https://github.com/hemashishi12/mixed-outline/releases/latest) · [Changelog](CHANGELOG.md)

![Illustrated Markdown note with headings and three nested list levels shown in the Mixed Outline sidebar](docs/hero.svg)

## Quick start

1. In Obsidian, open **Settings → Community plugins → Browse**. Search for **Mixed Outline**, then install and enable it.
2. Open a Markdown note and run **Mixed Outline: Open mixed outline** from the command palette. You can also use the ribbon's outline icon.
3. Click a row to jump to the corresponding line in editing or Reading view. Use the chevrons to fold branches or the toolbar to collapse or expand the whole tree.

Requires **Obsidian 1.5.0 or later**.

### Try it with a note

```markdown
# Field notes

## Survey

1. Prepare: check the equipment
   1. Batteries: pack a spare
      1. Charger: confirm the cable
2. Record: log the conditions

## Review

1. Compare: summarize the readings
```

The sidebar groups the list under **Survey**, then starts a new branch at **Review**. **Prepare**, **Batteries**, and **Charger** each use their own level's color. The outline recognizes ATX headings and numbered markers such as `1.` and `1)`. It skips unordered lists, task branches, and code blocks.

## Keyword colors

Go to **Settings → Mixed Outline → Numbered-list colors**. **Color list keywords** is on by default. Expand **Color options** to customize it.

| Setting | Default | Use it to |
| --- | --- | --- |
| Show keyword colors in notes | Off | Use the sidebar colors in Live Preview, Source mode, and Reading view. |
| Ignore formatting spaces | On | Continue through single spaces between Chinese characters and Latin letters or digits. |
| Maximum colored characters | 100 | Set a character limit from 1 to 500. |
| Colors by level | Original seven colors | Set a color for each of levels 1–7. Deeper lists use level 7. |

Color applies to the text after the list marker and stops at the first punctuation mark, whitespace, or the character limit. Latin letters and digits count toward the limit. With **Ignore formatting spaces** enabled, `计划 API 方案：说明` and `版本 123 草案：说明` both stay colored up to the colon. The formatting spaces are excluded from the character count.

Choose **Original seven colors**, **Cool Macaron**, or **Cool Morandi** from **Preset**. Set your seven colors and choose **Save preset** to name a palette you can reuse. New installs and upgrades from versions without coloring start with **Original seven colors**. Saved options, colors, custom presets, and remembered folds carry over on upgrade.

## Navigation and folding

Choose **Settings → Mixed Outline → Startup and following → Outline mode**. All four modes support editing and Reading view.

| Mode | Behavior |
| --- | --- |
| Remember manual folds (default) | Restore each note's fold state when you switch notes or reopen Obsidian. |
| Follow cursor | Reveal the branch at the editing caret or where you click or select text in Reading view. |
| Follow scroll | Follow the visible section as you scroll. |
| Follow cursor and scroll | Respond to both position changes and scrolling. |

Switch back to **Remember manual folds** to restore your saved folds. **Toggle scroll following** switches between **Remember manual folds** and **Follow scroll**, or between **Follow cursor** and **Follow cursor and scroll**.

Use **Jump to start** and **Jump to end** from the sidebar toolbar or command palette. Both focus the editor. **Jump to end** places the caret on an empty final line, adding a newline when needed. Assign shortcuts in **Settings → Hotkeys**. Use **Refresh mixed outline** for a manual refresh.

## Manual installation

Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/hemashishi12/mixed-outline/releases/latest). Place all three files in `.obsidian/plugins/mixed-outline/` inside your vault, then enable **Mixed Outline**. To update manually, replace those files and reload the plugin. Copying these three files preserves your existing `data.json`.

## Privacy

Mixed Outline processes note text locally. Settings, presets, and per-note fold records are stored in the plugin's `data.json` in your vault.

## Development

The plugin runs directly from `main.js` and `styles.css`. Run the tests with Node.js 18 or later.

```sh
node --check main.js
node --test
```

Copy the same three plugin files to a development vault and reload. On Windows, use the installation's `Obsidian.com` if the CLI is unavailable on PATH. For long runtime checks, put JavaScript in a temporary file and load it with a short `eval` call to keep the Windows CLI argument small.

- Use the parser's `listLevel` for colors so the first numbered list under any heading starts at level 1. In Reading view, resolve a list item's block-relative `data-line` with its postprocessor section's `lineStart`.
- Keep the stored settings fields and command IDs stable. Copy the active palette when saving a preset. Persist manual fold state separately from cursor and scroll following.
- Keep hidden list frames in the parser so blank lines and continuation blocks preserve the correct ancestry. Match the active note when processing Reading-view interactions.

For releases, commit the updated `manifest.json` and `versions.json` and publish the matching GitHub tag as a release with the three plugin files attached individually. Use a numeric tag such as `1.5.0` and verify the published assets against the tagged source. Obsidian Community Plugins picks up updates from the [repository's releases](https://docs.obsidian.md/plugins/releasing/submit-plugin).

## Feedback and license

[Open an issue](https://github.com/hemashishi12/mixed-outline/issues) with your Obsidian version, plugin version, and a minimal example using sample text. Mixed Outline uses the [MIT License](LICENSE).

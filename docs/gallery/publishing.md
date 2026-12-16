# Sharing a Mach mod

I use the [gallery](https://machmail.dev/gallery/) to share a change to my copy of Mach.
The code lives in the author's GitHub repo. A listing doesn't require a PR.

## From Mach

In the macOS development app, open **Customize → Mods**.

- **Gallery** shows the examples bundled with Mach and looks up community entries on GitHub. On the website, **Add to Mach** copies a link. Paste it into the Customize chat to open the same review.
- **Remix** on an installed mod makes a draft with a new filename. In the gallery it puts the recipe into a new chat. Edit it before sending. The original stays put.
- **Share** packages one personal mod. Describe what it does or use **Draft listing** to send the source to your selected builder for a first pass. Include enough detail to rebuild it, and optionally attach a PNG. Check the source and screenshot for real mail, addresses, tokens or personal details. Mach includes the selected source file as written. It doesn't collect chat logs, the previous version or an inbox screenshot.
- **Propose for core** starts an interactive Codex or Claude Code session in the Mach checkout. I use this when I want to maintain a feature as part of the app. The agent gets a temporary copy of the mod and instructions to work on a separate branch, test the change and ask before pushing a draft PR to [bborn/mach](https://github.com/bborn/mach). Review its work in the session. This agent can run commands and edit files. Keep the session open until it has read the prototype.

Sharing needs Git, the GitHub CLI and a signed-in GitHub account with push access.
The terminal in Mach shows the account and filenames. Type `publish` to create a
**public** repo named `mach-<id>`. If it already exists, update it from your
own checkout. The gallery checks the default branch hourly.

## From a repository

Use one public, non-fork GitHub repository per mod. Add the topic `mach-mod`
under the repo's About settings. Put these files at its root.

| File | Contents |
| --- | --- |
| `mach-mod.json` | Listing metadata as below |
| `RECIPE.md` | A plain-language description of how to reproduce the mod, up to 4,000 characters |
| `quick-search.js` | For a recipe, the [personal mod](../examples/quick-search.js) named after its ID |
| `preview.png` | Optional screenshot with sample data |

```json
{
  "id": "quick-search",
  "kind": "recipe",
  "name": "Quick search",
  "category": "Shortcuts",
  "description": "Jump to unread mail, attachments or starred conversations."
}
```

Start the ID with a lowercase letter. Use lowercase letters, digits and hyphens
up to 64 characters. Names and descriptions fit on one line, up to 60 and 180
characters respectively. Categories are Mail, Calendar, Shortcuts, Appearance
and Other. Keep the listing under 4 KiB and each source file under 128 KiB.

For a **sandboxed plugin**, use `"kind": "plugin"` and replace the personal
script with [`mach-plugin.json` and `main.js`](../plugins.md). The plugin ID
must match the listing. A sidebar view needs `"sidebar"` in `capabilities.ui`
and a view with `"surface": "sidebar"` in `contributes.views`. Mach renders
the plugin's view using its own UI controls.

## What gets installed

Community listings are unreviewed. Mach treats personal mod source as a reference
on GitHub. **Remix** lets your builder work from the recipe. Read the recipe
before sending it and review the generated JavaScript before applying it.
Personal mods have the same access as the mail window.

For a sandboxed plugin, Mach fetches the manifest and module at the displayed
commit and shows its permissions before installation. Manage it under
**⌘K → Plugins**. To replace it, remove the installed version and review
the new one. Gallery changes never update installed files automatically.

The [indexer](../../scripts/gallery.mjs) reads public repository metadata and
files without running contributor code. Its [workflow](../../.github/workflows/gallery.yml)
writes a JSON catalog on the `codex/gallery-index` branch when results change.
The site links to the indexed commit. Removing the topic removes the entry on
the next successful refresh. Existing public commits may still be accessible.

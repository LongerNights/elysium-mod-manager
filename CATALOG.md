# Elysium catalog

The list of mods Elysium Mod Manager can install, plus the tooling that turns it into something fast to fetch.

| File | What it is |
|---|---|
| `catalog.json` | Hand-edited list of mods, presets and loader parts. The only file maintainers edit. |
| `resolved.json` | Written by the resolver: latest release tag, download URL, size and SHA-256 for every entry. Never edit it by hand. |
| `schema/catalog.schema.json` | JSON Schema for `catalog.json` (v1). |
| `tools/resolve.mjs` | The resolver. |
| `tools/validate.mjs` | Schema and cross-reference checker. |
| `.github/workflows/resolve.yml` | Runs tests, validation and the resolver every 30 minutes, on push and by hand. Commits `resolved.json` only when it changed, and publishes both files on GitHub Pages. |

Nothing is re-hosted. Every download is a release asset on the author's own repository.

## Adding a mod

1. Find the author's release page and check that the latest release has a `.dll` asset (a zip-only release is not supported yet).
2. Add an object to `mods` in `catalog.json`:

```json
{
  "id": "ikculling",
  "name": "IK Culling",
  "section": "community",
  "category": "Optimization",
  "author": "Raidriar796",
  "summary": "Plain-language one-liner, 90 characters at most.",
  "description": "A longer description. Markdown allowed.",
  "repo": "owner/repo",
  "asset": "IkCulling.dll",
  "file": "IkCulling.dll",
  "rmlName": "IkCulling",
  "assembly": "IkCulling",
  "kind": "mod"
}
```

   * `id` is a lowercase slug and is **never reused**. Clients store it in profiles.
   * `asset` is the exact release asset name, or `"re:^IkCulling.*\\.dll$"` for names that carry a version.
   * `file` is the name on disk in `rml_mods` (for `kind: "library"`, in `rml_libs`). `rmlName` is the name RML prints in its log; `assembly` is the .NET assembly name. Both are used to recognise mods that are already installed, so check them against a real install.
   * `dependencies` and `conflicts` list other mod ids. A dependency is normally a `library`.
   * `host` is optional. Leave it out for GitHub. For a Forgejo or Gitea host (Codeberg, git.unix.dog) set it to the host name, for example `"host": "codeberg.org"`. The resolver then uses `/api/v1` and refuses assets served from any other host.
3. Run `npm run validate` and `npm test`. Optionally run `node tools/resolve.mjs --only <id>` to prove the release resolves (set `GITHUB_TOKEN` to avoid the 60 requests an hour limit).
4. Open a pull request. The Action resolves the new entry after the merge.

To add the mod to a preset, put its id in that preset's `mods` list. The preset with `"default": true` is installed on first run.

## Endorsed or Community

* **Endorsed**: Elysium has read the source or run the mod and stands behind it. Shown first, installed with one click.
* **Community**: added because people use it, not reviewed. Users must accept a one-time "I understand" prompt before installing, and it carries a badge.

New entries start as `community`. Move one to `endorsed` only after a review, by changing `section`. Ids stay the same, so nothing breaks for people who already have it.

## The resolver

```
node tools/resolve.mjs [--catalog catalog.json] [--out resolved.json] [--only id,id]
                       [--offline] [--fixtures dir] [--concurrency 6] [--strict]
```

* Asks each repository for its latest published release (drafts and prereleases are skipped), picks the asset, downloads it, checks that it starts with `MZ`, and records version, URL, size, SHA-256, publish date and the first 500 characters of the release notes.
* **Caching**: the previous `resolved.json` is the cache. An entry is only downloaded again when its release id, asset id, size or asset timestamp changed (so rolling tags such as `latest` are caught).
* **Rate limit**: repositories shared by several entries are asked once. If GitHub says the limit is reached, the run stops asking and keeps the previous entries. `GITHUB_TOKEN` raises the limit from 60 to 5000 requests an hour; it is only sent to `api.github.com`, never with downloads.
* **A bad entry never breaks the run**: it keeps its previous resolved value (or is left out if there was none) and is reported as a warning. `--strict` exits 1 when an entry could not be resolved at all.
* `generated` only changes when an entry changes, so the Action does not commit empty updates.
* `--offline` makes no requests and just re-emits the cache. `--fixtures dir` reads recorded API responses (used by the tests): `dir/<host>/<owner>__<repo>.json` is the release, `dir/<host>/<owner>__<repo>/<asset>` the file.

## Tests

`npm test` (Node 24, no dependencies) uses recorded API responses in `tests/fixtures` and never touches the network. Run `npm run validate` to check the real `catalog.json` and `resolved.json`.

## One-time repository setup

* Settings, Pages: set the source to "GitHub Actions".
* Settings, Actions, General: workflow permissions must allow read and write (the resolver pushes `resolved.json`).
* The client fetches `https://<org>.github.io/<repo>/resolved.json`, falling back to `raw.githubusercontent.com`.

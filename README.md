# Elysium Mod Manager

A simple, good-looking mod manager for [Resonite](https://resonite.com).

- Installs ResoniteModLoader and Harmony for you and keeps them up to date.
- One-click installs from a curated catalog, with a recommended performance set out of the box.
- Keeps your mods updated automatically.
- Watches the game for crashes, turns off the mod that caused one, and turns it back on once it's fixed.
- Profiles for different sets of mods, and a Play button that launches Resonite in desktop or VR.

## Download

Get the latest installer from the [Releases page](https://github.com/LongerNights/elysium-mod-manager/releases/latest) and run `ElysiumModManager-Setup-<version>.exe`. It installs just for you and doesn't need an administrator password. After that the manager updates itself.

### Windows says "Windows protected your PC"

The installer isn't code-signed yet, so Windows warns you the first time you run it:

1. Click the small **More info** link in the blue window (not "Don't run").
2. Click **Run anyway**.

If your browser warns about the download, choose **Keep** first.

## Feedback

Found a bug or a mod that misbehaves? [Open an issue](https://github.com/LongerNights/elysium-mod-manager/issues). Settings → "Open latest log" helps a lot.

## What's in this repository

This repository holds the releases and the mod catalog the manager reads. The app's source code is not public.

- `catalog.json`: the list of mods the manager offers. See [CATALOG.md](CATALOG.md) to suggest or add one.
- `resolved.json`: generated automatically from each mod's latest release.

Mods are always downloaded from their authors' own release pages; nothing is re-hosted here.

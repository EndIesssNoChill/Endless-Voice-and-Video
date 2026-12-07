# Endless Voice & Video

Voice changer, soundboard, musicboard, AI text-to-speech, web audio player, music remixer, and video/photo editor for Windows, all in one app. Everything plays out a virtual cable, so your party on Discord, Xbox Game Bar or any browser call hears it.

## Just want to use it?

1. Go to [**Releases**](../../releases/latest) and download `Endless-Voice-and-Video-Setup-x.x.x.exe`.
2. Run it. It installs in one click and opens by itself, with shortcuts on your desktop and Start menu.
3. Install [VB-Audio Virtual Cable](https://vb-audio.com/Cable/) (free) so other people can hear your audio.
4. In Discord, Game Bar or wherever you talk, set your **microphone** to **CABLE Output**.

The app's **How to set up?** button walks you through step 4 for each platform.

> Windows may show a SmartScreen warning because the installer isn't code-signed. Click **More info**, then **Run anyway**.

## Features

- **Voice Mods**: pitch, speed, echo, alien, autotune and more, live on your mic.
- **Soundboard / Musicboard**: tap-to-play clips and tracks, with volume up to 300%.
- **Auto Music Turn Down When Talking**: music dips automatically while your mic hears you. Toggle it in the bottom bar.
- **Text To Speech AI**: thousands of character voices (needs a free Fish Audio key).
- **Web Audio**: built-in browser for YouTube, SoundCloud and more that plays straight to your party, with its own 0–300% volume.
- **YT → MP3, Music Remixer, Video Editor, Photo Editor, Recording, Prompt To Image**.

## Running from source

Requires [Node.js](https://nodejs.org/) on Windows.

```bash
npm install
npm start
```

To build the installer yourself, run `npm run dist` (or `build-installer.bat`). The installer lands in `dist/`.

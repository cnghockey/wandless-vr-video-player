<p align="center"><img src="brand/wandless-banner.png" alt="Wandless VR Video Player: watch VR video with your hands alone. No remote. No controllers." width="760"></p>

# Wandless VR Video Player

**Watch VR video on your Meta Quest with your hands alone. Leave the controllers in the drawer.**

A VR180 and flat video player with hand tracking. Free and open source. No account. No ads. Nothing to install on the headset.

[Try it now](#try-it-now-in-one-minute) · [Why Wandless](#why-wandless) · [Install](#install-on-your-pc) · [Guide](GUIDE.md) · [Limits](#honest-limits) · [Support](#support--donate)

## Try it now, in one minute

No PC, no install. On the headset, open this address in the Meta Quest Browser:

**<https://cnghockey.github.io/wandless-vr-video-player/>**

Tap **Choose videos**, pick a video that is stored on the headset, then tap **Watch in VR**.

## Why Wandless

### 🤏 Your hands are the remote

| Do this | Get this |
|---|---|
| Pinch with two hands, pull apart | Zoom in |
| Pinch with one hand, move it | Turn the picture, or put the screen where you want it |
| Flick a hand | Skip 1 minute forward, or 30 seconds back |
| Press your palms together | Pause, and play again |
| Pinch twice | Open the menu |

Rest your hands in your lap and nothing happens. You can eat popcorn.

### 🛋️ The person stands in your room

Open a passthrough video and the background goes away by itself. Wandless looks at the picture to find the mask or the plain background: no settings, no special file name.

### 🎬 Your files, as they are

- **Subtitles in VR:** from a file next to the video, or from inside the video.
- **Any audio track** of the file, even those that the headset's browser cannot switch to. DTS sound plays too, through your PC.
- **Speed from 0.5× to 3×,** in small steps. Wandless remembers your speed and your languages for the next video.
- **VR180 and flat video.** Watch a normal film on a screen as large as you like.

### 💻 Your PC does the work, without the work

Double-click one file on Windows. There is no terminal and no administrator password. A control page shows the address to type on the headset, and you pick your video folders in the normal Windows window. New versions install with one button.

### ✈️ It works on a plane

The whole player is one file of less than 1 MB. Save it on the headset, copy your videos, and watch with no PC and no network.

### 🔒 What you watch is your business

Your videos go from your PC to your headset, over your own Wi-Fi. A passcode protects the library, and wrong tries lock it. The only thing that Wandless asks the internet is "is there a new version?", and you can turn that off.

## Install on your PC

1. Download `Wandless.exe` from the [latest release](https://github.com/cnghockey/wandless-vr-video-player/releases/latest).
2. Double-click it. Windows may say "Windows protected your PC", because the file is not signed: click **More info**, then **Run anyway**.
3. A control page opens. Choose a passcode, add your video folders, and type the address it shows in the Meta Quest Browser.

The [guide](GUIDE.md) shows each step, the gestures, passthrough and airplane mode. For previews, passthrough videos from the PC and audio tracks, it also tells you how to add the free tool ffmpeg.

## Honest limits

- Tested on a Meta Quest 3S with the Meta Quest Browser, and on Windows 11. Other browsers may not give the page your hands.
- Not there yet: VR360, controllers, "continue where I stopped", choosing the next video inside VR, and picture subtitles (DVD, Blu-ray).

The full list, and how everything works inside, is in the [technical reference](docs/REFERENCE.md).

## Support / donate

Pinch your fingers, pause the movie. No wand, no controllers, still magic. Making it look this easy took a lot of evenings.

If this was useful to you and you like what we do, consider sending a few sats our way:

⚡ **`sats4ai@blink.sv`**

(It's a **Bitcoin Lightning** address: pay it from any Lightning wallet. Looks like an email, isn't one. Lightning sats only: no on-chain, no fiat, no cards, no altcoins, no refunds on gratitude.)

Or open the pay page: <https://pay.blink.sv/sats4ai>

Not this time? That's cool too. We've been there. A star on the repo is a free hug.

(The control page has the same Donate card. Wandless itself never opens the pay page: only your click does.)

## More from us

- [VLC for Android subtitle URL fix](https://github.com/cnghockey/vlc-android-subtitle-url-fix): VLC for Android shows the subtitles that Jellyfin for Android TV sends it.
- [Bestway Spa Relay](https://github.com/cnghockey/bestway-spa-relay): control a Bestway SmartSpa / Lay-Z-Spa from Home Assistant or Homebridge.
- [EvoStart Car Relay](https://github.com/cnghockey/evo-start-relay): start, stop, lock and unlock an EvoStart / Fortin EVO-START LTE remote starter from Home Assistant or Homebridge.
- [Sats4AI](https://sats4ai.com): AI tools that people and AI agents pay per call with Bitcoin over Lightning. No signup.

## Made by

Wandless is open source (MIT). It comes from the same people as [Sats4AI](https://sats4ai.com): AI tools that people and
AI agents pay for with Bitcoin over Lightning. No signup. No KYC.

Our other open source work is on [github.com/cnghockey](https://github.com/cnghockey). For example, the
[Sats4AI MCP server](https://github.com/cnghockey/sats4ai-mcp-server) and the
[L402 client examples](https://github.com/cnghockey/sats4ai-l402-examples). Check them out.

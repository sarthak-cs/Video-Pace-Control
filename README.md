# Video Pace Control

A lightweight Web browser extension that gives you control over HTML5 video playback speed across websites or nearly every browser (tested on Chrome, Brave and Edge).

Adjust playback speed directly from the extension popup or use keyboard shortcuts. An optional floating overlay provides quick access to speed controls while watching a video.

## Demo

![Extension popup at 1x speed](assets/SS1x.png)
![Extension popup at 2x speed](assets/SS2x.png)
![Floating overlay](assets/SSOL.png)

![Watch the full demo](assets/SR.mp4)

![LinkedIn post](https://lnkd.in/p/grUBpZcf)


## Features

- **Custom playback speed**: adjust video speed beyond the standard options offered by many websites.
- **Quick presets**: select common playback speeds without manually entering a value.
- **Keyboard shortcuts**: increase, decrease and reset playback speed.
- **Floating overlay**: optional on-video controls for quick speed adjustments.
- **Time remaining**: view the estimated remaining video duration at the selected playback speed.
- **Per-tab speed control**: apply speed settings to videos in the active tab.
- **Site preferences**: save a preferred playback speed for a website.
- **Native speed handling**: avoid forcing videos to 1× when no extension speed preference has been set.

## Installation



### Install from the Chrome Web Store

The extension will be available here after publication:

[Chrome Web Store - Video Pace Control](https://chromewebstore.google.com/detail/hlkjnpjmencpgnhopkgkfedfimkdijjp?utm_source=item-share-cb)

### Install manually

1. Download or clone this repository. Download the latest ZIP from the
   [Releases](https://github.com/sarthak-cs/Video-Pace-Control/releases) page.
2. Extract the project folder if it was downloaded as a ZIP.
3. Open `chrome://extensions/` in Google Chrome (your-browser://extensions/ depending on your browser).
4. Enable **Developer mode**.
5. Select **Load unpacked**.
6. Choose the project folder containing `manifest.json`.

The extension should now appear in your Web browser.

## Keyboard Shortcuts

Video Pace Control provides shortcuts for:

| Action | Shortcut |
|---|---|
| Increase speed | `Alt+Shift+L` |
| Decrease speed | `Alt+Shift+J` |
| Reset speed | `Alt+Shift+K` |

Shortcuts can be viewed or changed from Chrome's extension shortcut settings:

`chrome://extensions/shortcuts` (your-browser://extensions/shortcuts depending on your browser)

Website keyboard shortcuts may conflict with extension shortcuts. You can customize them if needed.

## Floating Overlay

The floating overlay can be enabled or disabled from the extension popup.

It provides quick access to playback speed adjustments without opening the popup. Overlay compatibility may vary across websites because individual video players implement their interfaces differently.

## Project Structure

```text
Video-Pace-Control/
├── assets/
│   ├── logo.svg
│   └── ...
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── scripts/
│   ├── background.js
│   └── content.js
├── manifest.json
└── README.md
```

## Compatibility

The extension is designed for websites that use HTML5 video.

It has been tested on websites including:

- YouTube
- Vimeo
- Reddit
- Instagram
- Archive.org
- Google Drive
- LinkedIn

Playback and overlay behavior can vary depending on the website's video player and implementation.

## Permissions

The extension uses Chrome's storage permission to retain relevant settings and preferences.

It uses content scripts to interact with HTML5 video elements on supported websites.

## Privacy

Video Pace Control does not require an account or collect personal information through a remote service. Playback controls and extension preferences are handled locally by the extension.

## Development

This project uses:

- JavaScript
- HTML
- CSS
- Chrome Extensions Manifest V3

Contributions, bug reports and suggestions are welcome.

## License

No license has been specified yet. All rights are reserved by the copyright holder unless a license is added to this repository.

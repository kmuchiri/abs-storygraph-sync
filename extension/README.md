# ABS → StoryGraph Browser Extension (Manifest V3)

Automatically syncs your Audiobookshelf listening progress to StoryGraph using your own logged-in browser session — avoiding headless server Cloudflare blocks.

## Installation (Chrome / Edge / Brave / Arc)

1. Open your browser's extensions page:
   - Chrome / Brave / Arc: `chrome://extensions`
   - Edge: `edge://extensions`
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `extension/` folder.

## Setup

1. Open your `abs-storygraph-sync` web UI (default: `http://localhost:5465`).
2. Under **Browser Extension Auto-Sync**, copy your **Extension API Token**.
3. Make sure you are signed in to [app.thestorygraph.com](https://app.thestorygraph.com) in your browser.
4. Click the **ABS → StoryGraph** extension icon in your toolbar, paste your **Sync Server URL** and **Extension API Token**, and click **Save Settings**.
5. Click **Sync Now** to run your first sync — after that, auto-sync runs in the background every 15 minutes (configurable) whenever your browser is open.

If StoryGraph ever logs you out or requires verification, the extension icon shows a `!` badge — click **Open StoryGraph** in the popup, sign in normally, and syncing resumes automatically.

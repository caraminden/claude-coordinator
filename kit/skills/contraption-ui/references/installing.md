# Installing as its own app

Part of `citadel:contraption-ui` (its SKILL.md has the file list, tokens and rules).

Each contraption installs as its own app beside Citadel's. Live, each is on its own host,
`<name>.citadel.zip` (#709); without that (a dev copy, a preview) they share Citadel's origin and Chrome
tells them apart only by the manifest, so the rules below hold either way (Cara, 2026-11-04: "I want each app to be able to install
independently"), and every contraption ships one with a rail icon (Cara, 2026-11-09: "both of these
should be the default behavior for new contraptions"). The starter has both: `manifest.webmanifest`
(replace `my-app`), `icon.svg` and `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, which are
stand-ins to redraw (render the PNGs from your SVG, e.g. `rsvg-convert -w 512 icon.svg -o icon-512.png`;
the maskable one without the rounded corners, its mark inside the middle 80%).

- **`id` and `scope` are `/apps/<name>/`**, written root-absolute with the trailing slash. A relative
  `id` resolves against the origin, not the manifest, so `"./"` is `/`: Citadel's id.
- **`start_url` inside the scope**, and never a scope wider than yours: `/` or `/apps/` stops every
  other app installing on that device.
- **Link it relatively**: `<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">`.
  `/manifest.webmanifest` is Citadel's. Without `crossorigin="use-credentials"` the browser
  asks for it with no login, which fails when your app refuses a request with no identity, or when the manifest isn't a
  `.webmanifest` or `.json` file (Citadel refuses it then). A manifest on your
  open paths never gets an identity, whatever the link says: serve it without asking for one.
- **Icons: a 192 and a 512 px PNG** with purpose `any` (a maskable 512 too, ideally), served by your app.
  An SVG alone gets no Install on Android, only "Add to home screen". Also `name` and
  `display: "standalone"`.
- A service worker is optional; if you have one, its scope is `/apps/<name>/`.

The app rail has an **Install <your title>** button for you, framed in Citadel or on your own page,
which picks the way this browser can install you (the browser's dialog, your page in a new tab or in
Chrome itself, or the iOS Share hint; [rail-and-drawers.md](../rail-and-drawers.md), "Installing you"). Opened from Citadel's
rail, your page is in a frame and Chrome only sees Citadel's page, so that button is the way in.
Every deploy checks most of the above (Citadel's `src/pwa-check.ts`), a missing `crossorigin` only when the manifest fails
without a login. It fills an empty registry icon from
your manifest; what's wrong comes back as **To do** lines, and goes to your home scheme's Taskmaster
(references/api.md, "Running and deploying").

Two Android caveats:

- **Icons are fetched without your login** by Android's app builder, so it gets a 401 and uses the icon the page already
  loaded. Installing still works, but Chrome may then offer needless updates. To stop that, an admin adds just the icon
  files to your open paths (like `/icon-192.png`), and your server serves them without asking for an identity.
- **A device that installed Citadel before #270** still has Citadel's old scope `/`, which claims every `/apps/` page:
  Chrome shows "Open in Citadel" or nothing instead of Install. If `chrome://webapks` shows Citadel's scope as `/`,
  uninstall Citadel's app and install it again from `/c/`.

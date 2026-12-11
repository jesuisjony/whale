# Whale website

The public site for mywhalewallet.com: the landing page (`index.html`) and the docs page (`docs/index.html`). It is plain HTML and CSS with two small scripts. `theme.js` loads blocking in `<head>` and sets `data-theme` on `<html>` before the first paint, so no wrong theme flashes. It follows `prefers-color-scheme` until the visitor presses the theme toggle in the nav, and then it keeps that choice in `localStorage` (`whale-theme`). `site.js` runs the copy buttons, the host picker and the docs chapter highlight. There is no build step and no dependency. The design source is `../design/whale.pen`, and `../design/README.md` lists the code behind each claim on the page.

## Preview

```sh
cd site
python3 -m http.server 8080
```

Open http://localhost:8080. The Python server does not send the headers in `_headers`, so it does not test the Content-Security-Policy. Neither page has an inline script or an inline style, so `script-src 'self'` and `style-src 'self'` hold.

## Deploy

The site is deployed as Cloudflare Workers static assets (`whale-site`), serving the `site` directory directly with no build step:

| Setting | Value |
| --- | --- |
| Worker | `whale-site` |
| Build command | (empty) |
| Assets directory | `site` |

Cloudflare Workers static assets serves the folder as it is and reads `_headers` for the security headers. The dashboard is a separate app at app.mywhalewallet.com and is not part of this folder.

## Themes

Each color token in `styles.css` is `light-dark(light, dark)`, with the light and dark values of the matching variable in `whale.pen`. `color-scheme` picks the side: `data-theme="light"` or `"dark"` when `theme.js` ran, and the system preference otherwise. The one-color host logos flip in dark with `filter: invert(var(--invert))`. The hero sketch does not flip, as in the pen.

## Edit the copy

Every claim must match the code on `main`. Change `../design/README.md` in the same PR, and change both pages when a shared block changes: the install block, the comparison table and the Known issues block appear in `index.html` and in `docs/index.html`. Code links point at a fixed commit, so update the commit and the line numbers together.

## Third-party files

- `fonts/`: Geist and Geist Mono 1.9.2 from github.com/vercel/geist-font, under the SIL Open Font License (`fonts/OFL.txt`).
- `assets/icons.svg`: icons from Phosphor Icons 2.1.1, under the MIT License (`assets/icons-LICENSE.txt`). The `sun`, `moon` and `coffee` symbols were drawn for this site.
- `assets/logos/`: copied from `../design/logos`. See "Logo sources" in `../design/README.md`.
- `favicon.ico`, `favicon.svg`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `site.webmanifest`, `social-preview.png` and `assets/whale-logo*.svg`: copied from `../assets/brand`. See `../assets/brand/README-brand.md`.
- `assets/whale.svg`: the hero drawing, exported from the `WhaleBreachSketch` frame in `../design/whale.pen` (640×420, each path scaled from its geometry bounds into its node box, coordinates rounded to 0.1px).

## Support

The footer of both pages links to https://ko-fi.com/jesuisjony as a plain link with `rel="noopener"`. There is no Ko-fi script or remote image.

# getrover.me

The public landing page: plain HTML, CSS and a little JavaScript, no build tools and no npm dependencies. The Pages workflow ([`site.yml`](../.github/workflows/site.yml)) builds and deploys it on every push to `main` that touches it.

| File | What |
|---|---|
| `index.html`, `styles.css`, `main.js` | The page. Works without JavaScript; `main.js` adds play-in-view, the play/pause buttons and the copy button |
| `noscript.css` | Loaded only without JavaScript |
| `404.html`, `robots.txt`, `sitemap.xml`, `manifest.webmanifest`, `CNAME` | Served as they are |
| `fonts/` | Geist and Geist Mono (variable woff2, from the `geist` npm package) and their licence, `OFL.txt` |
| `build.sh` | Puts the site together with the clips and stills from `docs/images/` and the brand files |
| `check.mjs` | Checks the build: internal links and assets resolve, nothing loads from another origin |

The clips, stills and logos are not copied into `site/`: `build.sh` takes them from `docs/images/`, `docs/assets/brand/` and `packages/dashboard/public/`, so the repo keeps one copy.

## Preview it

1. Build and serve it (bash, repo root):

   ```bash
   bash site/build.sh && python3 -m http.server 8000 --bind 127.0.0.1 --directory dist/site
   ```

2. Open `http://127.0.0.1:8000`.

## Check it works

The same checks as the workflow (bash, repo root):

```bash
bash site/build.sh && node site/check.mjs && npx --yes html-validate@11.21.1 --config site/.htmlvalidate.json dist/site/index.html dist/site/404.html
```

You should see `ok: … files` and no output from html-validate.

## Troubleshooting

| Error | Fix |
|---|---|
| `missing media/…` from `check.mjs` | A clip or still was renamed in `docs/images/`. Update the name in `build.sh` and `index.html`. |
| `loads from another origin` | The page may not load anything from another site. Copy the file into the site instead. |
| The clips don't play | Serve the folder over HTTP as above; opening `index.html` as a file doesn't load the clips. |

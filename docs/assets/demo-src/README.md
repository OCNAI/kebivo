# Kebivo README demo source

`../demo.gif` is the kebivo.com homepage demo ([`demo.mp4`](https://kebivo.com/demo.mp4)), encoded for the README with `scripts/encode.sh`. A customer asks a made-up shop's chatbot "Do you ship to Canada?" and gets "Sorry, I don't know." The shop's app reports the question over REST, and Kebivo groups the repeats, routes them and lets the owner resolve the question. The five scenes are 1280x720 stills, each shown for 4 seconds with a 0.4 second crossfade, 18.4 seconds in all. The inbox in scene 3 is a real Kebivo inbox with sample data; the other cards are drawn.

| Scene | What it shows |
| --- | --- |
| 1 | The shop's chatbot cannot answer "Do you ship to Canada?" |
| 2 | The app sends `POST /api/v1/feedback` with the question and gets `202 accepted`, which means stored for processing; a note says MCP works too |
| 3 | Exact repeats join one inbox entry with 7 occurrences |
| 4 | A tag rule routes shipping questions to the store team's signed webhook |
| 5 | The shop owner adds a resolve note and marks the question resolved; Kebivo does not answer customers or edit the page |

## Re-encode the README GIF

The five scene stills are rendered from the kebivo.com website source, which is not public, and they are not committed here. Without them you cannot rebuild the GIF from scratch; the steps below record how `../demo.gif` was made. With the stills in this directory as `scene-1.png` … `scene-5.png`, build the 30 fps frame sequence and encode it. Encoding the stills keeps the GIF close to 900 KB; encoding the website MP4 directly carries its compression noise and roughly doubles the size.

```sh
cd docs/assets/demo-src
npm ci                 # provides ffmpeg-static
FF=node_modules/ffmpeg-static/ffmpeg
mkdir -p output/project
in=""; for n in 1 2 3 4 5; do in="$in -loop 1 -t 4 -i scene-$n.png"; done
"$FF" -y $in -filter_complex \
  '[0:v]fps=30[v0];[1:v]fps=30[v1];[2:v]fps=30[v2];[3:v]fps=30[v3];[4:v]fps=30[v4];[v0][v1]xfade=transition=fade:duration=0.4:offset=3.6[x1];[x1][v2]xfade=transition=fade:duration=0.4:offset=7.2[x2];[x2][v3]xfade=transition=fade:duration=0.4:offset=10.8[x3];[x3][v4]xfade=transition=fade:duration=0.4:offset=14.4[out]' \
  -map '[out]' output/project/%06d.png
bash scripts/encode.sh
```

`encode.sh` also writes `output/demo.mp4` and `output/demo-poster.png` as local review files (ignored by git). The website publishes its own MP4.

## Earlier Motion Canvas demo (0.2.0)

The Motion Canvas project in this directory made the earlier README GIF, where the app reported over MCP. It is kept for reference and no longer produces `../demo.gif`. Its product frames were captured from a fresh `ghcr.io/ocnai/kebivo:0.2.0` container with synthetic data, and its end card imports the Concept C lockup from `../logo/lockup.svg`.

```sh
cd docs/assets/demo-src
npm ci
npm run serve          # editor at http://localhost:9000
```

In the editor, open Video Settings and press Render. It writes PNG frames (1280x720, 30 fps) to `output/project/`, which `bash scripts/encode.sh` encodes.

### Re-capture its product frames

Use a fresh container and a free port 18321. This script seeds only synthetic `example.org` data and writes the screenshots to `shots/`. It uses Playwright from `frontend/node_modules` and Chromium; set `CHROMIUM=/path` if needed.

```sh
docker run -d --name kdemo -p 127.0.0.1:18321:8000 -v kdemo-data:/data \
  -e SECRET_KEY=$(openssl rand -hex 32) -e ENCRYPTION_KEY=$(openssl rand -hex 32) \
  -e ALLOWED_ORIGINS=http://127.0.0.1:18321 ghcr.io/ocnai/kebivo:0.2.0
printf 'DemoPassw0rd-2026\nDemoPassw0rd-2026\n' | docker exec -i kdemo python -m kebivo.cli bootstrap --email admin@example.org --password-stdin
node capture/capture.mjs
```

`capture.mjs` creates a Shop assistant project, store team webhook destination and shipping routing rule. Its first report uses MCP; the second uses REST. The crops used in the animation exclude the old header mark in the 0.2.0 container UI. No documentation change or automatic fix is depicted.

## Re-capture the README screenshots

The README inbox image (`../screenshots/inbox.png`) and the gallery in `docs/images` come from `make e2e-ui SCREENSHOTS=1` in the repository root. It creates the administrator on the setup page with the built-in sample data, so the inbox shows the Shop assistant sample.

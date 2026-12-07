# Destinations browser gate evidence

- Tested app build: `OCNAI/kebivo` commit `a8dd2fa8d4bdf4cc1582bf56e0ae49864ffb97eb`.
- Browser: Chromium at `/snap/bin/chromium` (headless, `--no-sandbox`).
- Desktop screenshots: 1280×900. Mobile screenshot and axe run: 390×844.
- The local app image was built from the pinned commit using `docker compose -f compose.yaml -f compose.e2e.yaml build app runner`.

## Results

- Keyboard only: opened an unused destination with Tab/Enter; the prompt moved focus to Project; selected the first project with ArrowDown; Tab/Enter submitted; the success notice received focus.
- Accessibility tree: exactly one `status` region contained the success text. The other mounted `status` region was empty. Axe reported zero violations on the destination panel at 390×844.
- No-project path: focus landed on “Create a project on the Dashboard first.”
- Save-time conflict: assigned the project fallback through the authenticated API after the page loaded; the UI rechecked on submit, announced “already has a fallback destination,” and focused that notice.
- Delayed save: held A’s PATCH, opened B, released A’s response; B showed no A notice. The authenticated project response still named A’s destination after a page reload.
- Browser console: no errors.

The accessibility tree confirms one live status subtree owns the success notice text; no assistive technology was running for a spoken-output recording.

## Screenshots

- `evidence/empty-project-focus-1280.png` — empty project path and focus.
- `evidence/successful-assignment-focus-1280.png` — keyboard flow and success notice.
- `evidence/already-has-fallback-focus-1280.png` — save-time conflict notice and focus.
- `evidence/stale-notice-suppressed-on-b-1280.png` — B selected during delayed A save.
- `evidence/destination-panel-390.png` — 390×844 panel used for axe.

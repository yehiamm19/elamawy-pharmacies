# El-Amawy Pharmacies — Reels Sync

This repository is used **only** for the automated Facebook Reels sync workflow for
https://elamawypharmacies.com/ (صيدليات العماوي).

- `.github/workflows/sync-reels.yml` — runs every 15 minutes (and on demand).
- `scripts/sync-reels.mjs` — reads the public Facebook page (Reels + Videos tabs), normalizes the latest 20 reels, signs the payload with Ed25519 (`REELS_SIGNING_KEY` secret) and writes the data files.
- `data/reels.json` / `data/reels.js` — the signed reels payload (data only; no website source code).

No website source files are stored in this repository.

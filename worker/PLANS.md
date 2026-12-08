# Lock worker: saved for later

Agreed with the owner on 2026-12-08 to come back to these two together.

## 1. Deploy the lock Worker from GitHub automatically
Today every change to `worker/lock-worker.js` has to be pasted by hand into Cloudflare
(placen-lock → Edit code → Deploy). Instead, a GitHub Actions workflow would deploy it on every push.

- Owner creates a Cloudflare API token limited to **Workers Scripts: Edit** on his account only,
  and saves it in GitHub → repo Settings → Secrets → Actions as `CLOUDFLARE_API_TOKEN`
  (plus `CLOUDFLARE_ACCOUNT_ID`). He never sends either to anyone.
- A `wrangler.toml` must declare the KV binding `KV` (namespace `placen-lock`, its id — not secret)
  so a deploy does not drop it; the secrets TUYA_ID, TUYA_SECRET, ADMIN_KEY, STAFF_KEY,
  WIFI_NAME, WIFI_PASS stay as they are in Cloudflare (wrangler keeps existing secrets).
- Before switching it on: two-step verification on the owner's GitHub account, because with this in
  place whoever controls the GitHub account can change the code that holds the Tuya keys.

## 2. Remove old guest codes without the page open (Cloudflare Cron)
Old guest codes are removed only when the codes page is open at, or after, the moment the new code is
confirmed. A scheduled run every 5 minutes would do the same tidy for every lock on its own.

- Add a `scheduled()` handler that, for each lock, runs the existing `tidy()`
  (removes older guest codes once the newest one is confirmed by the lock).
- Owner adds a Cron Trigger `*/5 * * * *` in placen-lock → Settings → Triggers (or via wrangler.toml
  once item 1 exists).
- Mind the free-plan limit of 50 subrequests per run: ~2 Tuya calls per lock plus the token.

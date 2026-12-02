# UploadOnce

Upload a video once — publish it to YouTube, Facebook, Instagram and TikTok.

A generic, public website. No personal information is stored in this repo.

## What's here

- `index.html` — the UploadOnce website (exported static build)
- `cloudflare-worker.js` — the automation API (Cloudflare Worker): OAuth callbacks, queue API, per-minute cron publishing, Stripe checkout/webhook
- `wrangler.toml` — Worker configuration
- `DEPLOY.md` — full deployment guide: deploy the Worker, register the Google / Meta / TikTok developer apps, connect Stripe, connect a custom domain

## How it works

1. A visitor signs in with Muse and connects their YouTube, Facebook, Instagram and TikTok accounts through the official OAuth sign-in pages.
2. They upload one video, write one title/description, and publish now or schedule it — per platform or all at once (Asia/Dhaka time).
3. The Cloudflare Worker stores the tokens server-side and publishes on schedule.

## Free vs Premium

Free: connect up to 3 apps. Connecting a 4th app requires Premium (Stripe checkout, wired to the Worker's Stripe endpoint — the site owner connects their own Stripe account).

## Live site

GitHub Pages serves `index.html` from this repo. Live publishing needs the Worker deployed and the platform developer apps registered — see `DEPLOY.md`.

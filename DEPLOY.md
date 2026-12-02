# UploadOnce — Deploy Guide

Everything here runs on **your own accounts**: your domain, your Cloudflare
account, your developer apps, your Stripe account. Nothing is shared with
anyone else's deployment.

## 1. Host the website

1. Put `index.html` and the `assets/` folder in a GitHub repository.
2. Host it anywhere static: GitHub Pages, Netlify, Vercel, or Cloudflare Pages.
3. In your host's settings, add your custom domain (for example
   `logeachi.org`) and create the DNS records it shows you at your
   registrar.

## 2. Deploy the automation API (Cloudflare Workers)

1. Install Wrangler: `npm install -g wrangler`, then `wrangler login`.
2. Create the three KV namespaces:
   - `wrangler kv namespace create TOKENS`
   - `wrangler kv namespace create QUEUE`
   - `wrangler kv namespace create USERS`
3. Copy the three namespace ids into `wrangler.toml` (they are marked
   `REPLACE_WITH_...`).
4. Add your platform secrets (see step 3 for where each comes from):
   `wrangler secret put GOOGLE_CLIENT_ID`, and the rest listed at the
   bottom of `wrangler.toml`.
5. Run `wrangler deploy`. You get a URL like
   `https://uploadonce-api.<your-account>.workers.dev` — or attach your
   own subdomain, e.g. `api.yourdomain.com`, in the Worker's settings.
6. In `index.html`, set `WORKER_API_URL` (top of the `<script>`) to that
   URL. The website's queue, connect callbacks and checkout button all
   talk to it from there.

## 3. Register the platform developer apps

- **Google / YouTube** — Google Cloud Console → create a project → enable
  **YouTube Data API v3** → create an **OAuth client (Web)**. Add the
  redirect URI `https://<your-worker-domain>/auth/google/callback`.
  Client ID + secret become `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
- **Meta / Facebook + Instagram** — developers.facebook.com → create an
  app → add the Facebook Login product → add the redirect URI
  `https://<your-worker-domain>/auth/meta/callback`. App ID + secret
  become `META_APP_ID` / `META_APP_SECRET`. Publishing permissions need
  Meta **app review** before real users can post.
- **TikTok** — developers.tiktok.com → create an app → enable the
  **Content Posting API** and request approval → add the redirect URI
  `https://<your-worker-domain>/auth/tiktok/callback`. Client key +
  secret become `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`.
- After an app is approved, fill in that platform's upload call inside
  `publishToPlatform()` in `cloudflare-worker.js` (each branch names the
  exact official endpoint) and run `wrangler deploy` again.

## 4. Connect your Stripe account (Premium payments)

The free plan includes up to **3 connected apps** (the limit is the
`FREE_APP_LIMIT` constant in both `index.html` and the Worker — change
it in both places if you ever want a different number). Premium unlocks
unlimited connections, paid through **your own** Stripe account:

1. Create / sign in to your Stripe account at dashboard.stripe.com.
2. Create a **Product** named e.g. "UploadOnce Premium" with a recurring
   **Price** (monthly). Copy the price id (`price_...`) →
   `wrangler secret put STRIPE_PRICE_ID`.
3. Copy your **Secret key** (`sk_live_...`, from Developers → API keys) →
   `wrangler secret put STRIPE_SECRET_KEY`.
4. Add a webhook (Developers → Webhooks) pointing at
   `https://<your-worker-domain>/api/stripe/webhook`, subscribed to
   `checkout.session.completed` (and `customer.subscription.deleted`).
   Copy its signing secret (`whsec_...`) →
   `wrangler secret put STRIPE_WEBHOOK_SECRET`.
5. In `index.html`, set `STRIPE_PUBLISHABLE_KEY` (top of the `<script>`)
   to your **Publishable key** (`pk_live_...`).

From then on, the website's "Upgrade to Premium" button asks the Worker
for a Stripe Checkout session, the user pays on Stripe's own page, and
the webhook flips their plan to Premium automatically.

## API reference (Worker endpoints)

| Endpoint | What it does |
| --- | --- |
| `GET  /api/health` | Liveness check |
| `GET  /auth/google\|meta\|tiktok/start` | Sends the user to the provider's official sign-in (authorize URL with scopes + encoded state) |
| `GET  /auth/google/callback` | Google OAuth redirect target — stores the YouTube token |
| `GET  /auth/meta/callback` | Meta OAuth redirect target — stores the Facebook token |
| `GET  /auth/tiktok/callback` | TikTok OAuth redirect target — stores the token |
| `POST /api/queue` | Add a publish job (body: userId, platform, title, caption, fileRef, publishAt) |
| `GET  /api/queue?userId=...` | List a user's jobs and statuses |
| `POST /api/checkout` | Create a Stripe Checkout session for Premium |
| `POST /api/stripe/webhook` | Stripe events — activates Premium on payment |
| Cron `* * * * *` | Every minute: publishes queued jobs whose scheduled time has arrived |

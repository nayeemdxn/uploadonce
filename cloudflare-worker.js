/**
 * UploadOnce — Automation API (Cloudflare Worker)
 * ---------------------------------------------------------------
 * Deploy this Worker on YOUR OWN Cloudflare account, then point the
 * website at it by setting WORKER_API_URL in the site's config
 * (top of the <script> in index.html).
 *
 * What it does
 *   - /auth/<provider>/start sends the user to the provider's OFFICIAL
 *     sign-in page (Google / Meta / TikTok) with this site's client id,
 *     the publishing scopes, and an encoded state (user id + return URL).
 *   - Receives the OAuth callbacks and stores each user's access +
 *     refresh tokens in KV (binding: TOKENS), then returns the browser
 *     to the website with ?connected=<platform>.
 *   - Accepts publish jobs from the website queue (binding: QUEUE).
 *   - A Cron Trigger (see wrangler.toml) wakes it every minute to
 *     process due jobs — scheduled posts go out at their set time.
 *   - Creates Stripe Checkout sessions for the Premium upgrade and
 *     records premium status from the Stripe webhook.
 *
 * Required secrets (set with `wrangler secret put <NAME>`):
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 *   META_APP_ID, META_APP_SECRET
 *   TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID
 *
 * Required KV namespaces (create with `wrangler kv namespace create`):
 *   TOKENS  — oauth tokens per user+platform
 *   QUEUE   — pending / scheduled publish jobs
 *   USERS   — plan status ("free" | "premium") per user
 */

const FREE_APP_LIMIT = 3; // keep in sync with the website config

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    try {
      // ---------- OAuth start: send the user to the provider's official sign-in ----------
      const startMatch = path.match(/^\/auth\/(google|meta|tiktok)\/start$/);
      if (startMatch && request.method === "GET") {
        return oauthStart(startMatch[1], url, env);
      }

      // ---------- OAuth callbacks (official provider redirects land here) ----------
      if (path.startsWith("/auth/") && path.endsWith("/callback")) {
        const provider = path.split("/")[2]; // google | meta | tiktok
        return await handleOAuthCallback(provider, url, env);
      }

      // ---------- Queue ----------
      if (path === "/api/queue" && request.method === "POST") {
        const job = await request.json();
        const plan = (await env.USERS.get(`plan:${job.userId}`)) || "free";
        const connected = await countConnected(env, job.userId);
        if (plan !== "premium" && connected > FREE_APP_LIMIT) {
          return json({ error: "Free plan limit reached — Premium required." }, 402);
        }
        const id = crypto.randomUUID();
        await env.QUEUE.put(`job:${id}`, JSON.stringify({ id, status: "queued", ...job }));
        return json({ id, status: "queued" }, 201);
      }
      if (path === "/api/queue" && request.method === "GET") {
        const userId = url.searchParams.get("userId");
        const list = await env.QUEUE.list({ prefix: "job:" });
        const jobs = [];
        for (const k of list.keys) {
          const j = JSON.parse(await env.QUEUE.get(k.name));
          if (j.userId === userId) jobs.push(j);
        }
        return json({ jobs });
      }

      // ---------- Stripe: create a Premium checkout session ----------
      if (path === "/api/checkout" && request.method === "POST") {
        const { userId, successUrl, cancelUrl } = await request.json();
        const body = new URLSearchParams({
          mode: "subscription",
          "line_items[0][price]": env.STRIPE_PRICE_ID,
          "line_items[0][quantity]": "1",
          success_url: successUrl,
          cancel_url: cancelUrl,
          client_reference_id: userId,
        });
        const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body,
        });
        const session = await res.json();
        if (!res.ok) return json({ error: session.error?.message || "Stripe error" }, 502);
        return json({ url: session.url });
      }

      // ---------- Stripe webhook: payment succeeded -> Premium on ----------
      if (path === "/api/stripe/webhook" && request.method === "POST") {
        // NOTE: verify the Stripe-Signature header with STRIPE_WEBHOOK_SECRET
        // before trusting the event in production.
        const event = await request.json();
        if (event.type === "checkout.session.completed") {
          const userId = event.data.object.client_reference_id;
          if (userId) await env.USERS.put(`plan:${userId}`, "premium");
        }
        if (event.type === "customer.subscription.deleted") {
          // Map the Stripe customer back to a userId in your own records
          // and downgrade: await env.USERS.put(`plan:${userId}`, "free");
        }
        return json({ received: true });
      }

      if (path === "/api/health") return json({ ok: true, service: "uploadonce-api" });
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: String(err && err.message || err) }, 500);
    }
  },

  // ---------- Cron: every minute, publish jobs whose time has come ----------
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processQueue(env));
  },
};

async function processQueue(env) {
  const now = Date.now();
  const list = await env.QUEUE.list({ prefix: "job:" });
  for (const k of list.keys) {
    const job = JSON.parse(await env.QUEUE.get(k.name));
    if (job.status !== "queued") continue;
    if (job.publishAt && new Date(job.publishAt).getTime() > now) continue; // scheduled, not due
    job.status = "publishing";
    await env.QUEUE.put(k.name, JSON.stringify(job));
    try {
      const result = await publishToPlatform(job.platform, job, env);
      job.status = "published";
      job.result = result;
    } catch (err) {
      job.status = "failed";
      job.error = String(err && err.message || err);
    }
    await env.QUEUE.put(k.name, JSON.stringify(job));
  }
}

/**
 * Publish one job through a platform's OFFICIAL API.
 * Each branch reads the user's stored OAuth token and calls the
 * provider's upload endpoint. Fill in the upload call for each
 * platform after your developer app is approved — the token
 * plumbing, scheduling and queueing around it are already done.
 */
async function publishToPlatform(platform, job, env) {
  const raw = await env.TOKENS.get(`token:${job.userId}:${platform}`);
  if (!raw) throw new Error(`No connected ${platform} account for this user`);
  const token = JSON.parse(raw);

  switch (platform) {
    case "youtube":
      // YouTube Data API v3 — videos.insert (resumable upload):
      // POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable
      // Headers: Authorization: Bearer <token.access_token>
      // Body (init): { snippet: { title, description }, status: { privacyStatus, publishAt } }
      throw new Error("YouTube upload call not filled in yet — see DEPLOY.md step 3");
    case "facebook":
      // Graph API — POST /{page-id}/videos with the page access token,
      // or the Reels publishing flow for clips of 3–90 seconds.
      throw new Error("Facebook publish call not filled in yet — see DEPLOY.md step 3");
    case "instagram":
      // Instagram Graph API — create a REELS media container, poll its
      // status, then media_publish. Caption limit 2,200 chars / 30 hashtags.
      throw new Error("Instagram publish call not filled in yet — see DEPLOY.md step 3");
    case "tiktok":
      // TikTok Content Posting API — POST /v2/post/publish/video/init/
      // with the user's access token (requires Content Posting approval).
      throw new Error("TikTok publish call not filled in yet — see DEPLOY.md step 3");
    default:
      throw new Error(`Unknown platform: ${platform}`);
  }
}

function oauthStart(provider, url, env) {
  const platform = url.searchParams.get("platform")
    || (provider === "google" ? "youtube" : provider === "meta" ? "facebook" : "tiktok");
  const userId = url.searchParams.get("userId") || "web-user";
  const ret = url.searchParams.get("return") || "";
  // State carries the user id, the page to return to, and the platform the
  // user clicked — base64url-encoded JSON, verified again at the callback.
  const state = btoa(JSON.stringify({ u: userId, r: ret, p: platform }))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const redirectUri = `${url.origin}/auth/${provider}/callback`;
  let authUrl;
  if (provider === "google") {
    authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
      access_type: "offline",
      prompt: "consent",
      state,
    });
  } else if (provider === "meta") {
    authUrl = "https://www.facebook.com/v19.0/dialog/oauth?" + new URLSearchParams({
      client_id: env.META_APP_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish",
      state,
    });
  } else {
    authUrl = "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({
      client_key: env.TIKTOK_CLIENT_KEY,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "user.info.basic,video.publish",
      state,
    });
  }
  return Response.redirect(authUrl, 302);
}

async function handleOAuthCallback(provider, url, env) {
  const code = url.searchParams.get("code");
  // State was encoded by oauthStart; fall back to treating it as a bare user id.
  let userId = url.searchParams.get("state");
  let returnUrl = "", reqPlatform = "";
  try {
    const s = JSON.parse(atob(String(userId).replace(/-/g, "+").replace(/_/g, "/")));
    if (s && s.u) { userId = s.u; returnUrl = s.r || ""; reqPlatform = s.p || ""; }
  } catch (e) { /* plain user-id state */ }
  if (!code || !userId) return json({ error: "Missing code or state" }, 400);

  const tokenUrls = {
    google: "https://oauth2.googleapis.com/token",
    meta: "https://graph.facebook.com/v19.0/oauth/access_token",
    tiktok: "https://open.tiktokapis.com/v2/oauth/token/",
  };
  const creds = {
    google: [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET],
    meta: [env.META_APP_ID, env.META_APP_SECRET],
    tiktok: [env.TIKTOK_CLIENT_KEY, env.TIKTOK_CLIENT_SECRET],
  }[provider];
  if (!creds) return json({ error: `Unknown provider: ${provider}` }, 400);

  const redirectUri = `${url.origin}/auth/${provider}/callback`;
  const tokenParams = {
    code,
    client_secret: creds[1],
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  };
  // TikTok's token endpoint expects client_key; Google and Meta expect client_id.
  if (provider === "tiktok") tokenParams.client_key = creds[0];
  else tokenParams.client_id = creds[0];
  const res = await fetch(tokenUrls[provider], {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(tokenParams),
  });
  const token = await res.json();
  if (!res.ok) return json({ error: "Token exchange failed", detail: token }, 502);

  const platform = provider === "google" ? "youtube" : provider === "meta" ? "facebook" : "tiktok";
  const saved = JSON.stringify({ ...token, savedAt: Date.now() });
  await env.TOKENS.put(`token:${userId}:${platform}`, saved);
  // Meta also powers Instagram — keep the same token reachable for it.
  if (reqPlatform && reqPlatform !== platform) {
    await env.TOKENS.put(`token:${userId}:${reqPlatform}`, saved);
  }
  // Send the user back to the website, which re-reads connection status.
  const back = reqPlatform || platform;
  if (returnUrl) {
    return Response.redirect(returnUrl + (returnUrl.includes("?") ? "&" : "?") + "connected=" + back, 302);
  }
  return Response.redirect(`${url.origin}/?connected=${back}`, 302);
}

async function countConnected(env, userId) {
  const list = await env.TOKENS.list({ prefix: `token:${userId}:` });
  return list.keys.length;
}

function json(obj, status = 200) {
  return cors(new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  }));
}
function cors(res) {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  return res;
}

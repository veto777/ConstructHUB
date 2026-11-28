# ConstructHUB Social

The Social Media suite sold as its own product, to any business, on its own host
(`social.<primary domain>`, e.g. `social.constructhub.us`). Same Express + React codebase, same
database, same accounts as ConstructHUB. Nothing is forked: the host decides which face the app shows.

Plans (owner, 2026-11-14): **Starter $19, Pro $79, Agency $449** a month, 7-day free trial.

## Where things live

| What | File |
| --- | --- |
| Prices, limits, trial length, plan cards and comparison rows | `shared/social-plans.ts` (the ONE place the numbers live) |
| Public pages, their titles/descriptions, networks named, FAQ, app paths | `shared/social-site.ts` |
| Host helpers (`SOCIAL_PREFIX`, `isSocialHost`, `socialBaseUrl`) | `server/site-context.ts` |
| robots.txt, sitemap.xml, canonical heads, snapshots for the social host | `server/static.ts`, `server/seo-html.ts` (`withSocialSeoHead`) |
| Prerender of the social host's public pages | `script/prerender.ts` (`prerenderSocialPages`) → `dist/public/prerender-social/` |
| Stripe: checkout, change plan, portal, webhook handlers | `server/social/billing.ts` (hooked into `server/stripe.ts`) |
| The subscription table and its readers | `server/social/subscription-store.ts` (`social_subscriptions`) |
| What a plan grants | `server/entitlements.ts` (`social`, `socialAccountsLimit`), `applySocialPlanGrants` |
| Connected-accounts cap | `server/social/account-cap.ts` |
| Cross-host OAuth state | `server/social/oauth-state.ts` (`social_oauth_states`) |
| The site in the browser | `client/src/social-site/` (router `app.tsx`), `client/src/lib/site.ts` (`isSocialSite`) |

## To change a price or a limit

Edit `shared/social-plans.ts`. Nothing else types a number. A changed price makes a new Stripe Price
on the next checkout (lookup key `chub_v1_socialplan_<plan>_month_<cents>`); existing subscribers keep
the price they were sold at until they change plan. Set `SOCIAL_TRIAL_DAYS = 0` to switch the trial off.
Then update the three price assertions in `server/social/plans.test.ts`, `billing.test.ts` and
`server/social-host.test.ts`.

## Plans and what they grant

| | Starter | Pro | Agency |
| --- | --- | --- | --- |
| Price a month | $19 | $79 | $449 |
| Brands (`business_locations` rows) | 1 | 5 | unlimited |
| Connected social accounts | 25 | 100 | unlimited |
| Scheduled posts | unlimited | unlimited | unlimited |
| Module `socialPublishing` | yes | yes | yes |
| Module `autoPosts` (writing help, auto mode) | no | yes | yes |
| Module `agencyWorkspace`, client workspaces, team seats | no | no | yes (unlimited) |
| Public API units a month | 0 | 0 | 250,000 |

Rules in `server/entitlements.ts`:

- Only an `active` or `trialing` social subscription grants anything (`past_due` and the rest pause it).
- A social plan is laid over whatever else the account has. Each limit is raised to **at least** the
  plan's number, never added on top, never lowered.
- A social-only account gets the stand-alone base (zero of every platform tool) plus the rows above,
  so it can create its brands (`POST /api/locations`) and post.
- The connected-accounts cap applies only when social publishing comes from a social plan alone.
  A platform plan (Pro and up), the `social` à la carte item and platform admins are **not capped** and
  are otherwise unchanged.
- The global API paywall (`server/platform-access.ts`) lets a social plan holder in, and
  `/api/social/billing/*` is open without a plan so a new account can buy one.

The posting schedule and its queue (Pro, Agency) and outbound webhooks (Agency) are built
(`server/social/queue.ts`, `server/social/webhooks.ts`) and named in the plan lists
(`shared/social-plans.ts` SOCIAL_COMPARISON and socialPlanBullets).

## Billing

A social plan is its own Stripe subscription on the account's one Stripe customer, like the CRM's:
`metadata.product = "social"`, one line on a `social_plan` price. The platform webhook
(`POST /api/stripe/webhook`, same endpoint and secret) hands every event for one to
`applySocialSubscription` / `endSocialSubscription` and never writes it to `subscriptions`.

- The plan is read from the subscription's own price, never from metadata or the browser.
  A subscription that names no social plan is recorded without one and grants nothing.
- One trial per account: only an account that never had a social subscription gets it.
- `POST /api/social/billing/checkout {plan}` → Stripe Checkout → back to `/welcome?checkout=success`
  (cancel: `/plans?checkout=canceled`) on the host the buyer is on.
- `POST /api/social/billing/change {plan}` changes the plan in place (prorated, invoiced at once,
  needs recent sign-in). `POST /api/social/billing/portal` opens Stripe's customer portal.
- No new Stripe env var and nothing to create by hand in Stripe: Prices are made by lookup key on
  the first checkout.
- No trial-ending email is sent by the app for a social subscription (the webhook branch is silent,
  like à la carte). **Turn on Stripe's own "trial ending" reminder email** in the Stripe dashboard
  (Settings → Billing → Subscriptions and emails) before launch, or add the email.

## Connecting accounts from the social host

Every network's redirect URI is registered on the **primary** host (`APP_URL`), and a sign-in session
belongs to one host. A connect started on `social.<domain>` comes back to
`<domain>/api/social/.../callback` with no session. `server/social/oauth-state.ts` covers it:

1. Start (on the social host only): the pending sign-in is **moved** out of the session into
   `social_oauth_states`, keyed by the sign-in's own random `state` (32 bytes), and the browser gets a
   cookie `chs_oauth_<hash>` on the parent domain (`Domain=<primary domain>`, HttpOnly, Secure,
   SameSite=Lax, path `/api/social`, 15 minutes).
2. Callback (primary host): one `DELETE … RETURNING` takes the row. The callback runs as the user who
   started it and the browser is sent to `https://<social host>/social-media/accounts?...`.

Properties (all covered in `server/social/oauth-state.test.ts`):

- Unguessable: 256-bit state; anything under 128 bits is refused.
- Single use: the row is deleted by the statement that reads it, whatever happens next.
- Expires: 15 minutes (the pending sign-in inside also carries its own 10-minute limit).
- Bound to the user: the row holds the starter's user id; the encrypted payload only opens for that
  id (AES-GCM with the user id as associated data) and the service re-checks it.
- Bound to the browser: the callback must carry the cookie from the start (only its SHA-256 is stored).
  Without it nothing is connected and the row is used up. This is what stops someone from starting a
  connect and handing the network's sign-in link to another person.
- No open redirect: the return host is written from the allowlist at the start and checked against it
  again at the callback. It is never read from the request.
- The main site is untouched: no row is written off the social host, and a callback whose state has
  no row uses the session exactly as before.

Because of the cookie, the product lives on **one** host: `social.<PRIMARY_DOMAIN>`. In production
`social.<other domain>` is 301'd to it. `APP_URL` must be on the primary domain.

Outstand (when configured) returns to the social host directly. YouTube (Google) and Google sign-in
run on the social host itself (see the console changes below).

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `SOCIAL_PREFIX` | `social` | Subdomain that serves the product. |
| `SOCIAL_URL` | unset | Optional canonical origin for links to the product generated from another host. |
| `OAUTH_HOSTS` | domains + portal hosts + social hosts | If this is **set** in production, add `social.<domain>` to it. |
| `SOCIAL_NATIVE_PUBLIC` / `SOCIAL_NATIVE_PUBLIC_NETWORKS` | unset | Existing switches. Until they open the networks, a customer sees **no** networks to connect (only admins and allowlisted emails do). |
| `VITE_FORCE_SOCIAL` | unset | Dev builds only: render the social site on any host. |

No new Stripe variable. `SOCIAL_ENCRYPTION_KEY` (existing) also encrypts the OAuth state rows.

Tables are created at boot: `social_subscriptions`, `social_oauth_states`.

## DNS / tunnel

1. Cloudflare DNS: `social` CNAME → the same tunnel as the apex (proxied), in the `constructhub.us` zone.
2. Tunnel: add the public hostname `social.constructhub.us` → the same service as the apex
   (`http://localhost:8110`).
3. Optional: the same for `social.constructionhub.app` (it only redirects to the primary social host).

## Console changes

- **Google Cloud (OAuth client used for sign-in)** — add Authorized redirect URIs:
  - `https://social.constructhub.us/api/auth/google/callback` (Sign in with Google)
  - `https://social.constructhub.us/api/social/youtube/callback` (connect YouTube)
  - and `https://social.constructhub.us` as an Authorized JavaScript origin if the client lists origins.
  This is the approach the CRM portal host already uses (it is an OAuth host). Until the URIs are
  added, Google sign-in on the social host fails with `redirect_uri_mismatch`; email and password work.
- **Apple** — nothing. "Sign in with Apple" exists only inside the iPhone app; the social host has
  no Apple button.
- **Meta, Instagram, Threads, TikTok, X, Pinterest, Reddit, Tumblr, Bluesky, Mastodon** — nothing.
  Their redirect URIs stay on the primary host.
- **Stripe** — nothing to create. Before launch: turn on the trial-ending reminder email, and make
  sure the customer portal allows cancelling.
- **Google Search Console** — add the `social.constructhub.us` property and submit
  `https://social.constructhub.us/sitemap.xml`.

## Run it locally as the social host

Two ways:

- Quick (client only): open `http://localhost:<port>/?site=social`. It is remembered for the tab's
  later pages; `?site=main` turns it off. Works on `localhost`, `127.0.0.1` and `*.localhost` only.
  The server still sees the main site, so the OAuth hand-off is **not** exercised.
- Full (server too): start the dev server with `SITE_DOMAINS=localhost PRIMARY_DOMAIN=localhost` and
  open `http://social.localhost:<port>/` (browsers resolve `*.localhost` to this machine). The
  server now treats the request as the social host.

To see the prerendered pages: `npm run build`, then look in `dist/public/prerender-social/`.

## What the browser shows on the social host

- Signed out: `/` landing, `/pricing`, `/auth`. An app path goes to `/auth`.
- Signed in, no plan: the plan picker on every path.
- Signed in with a plan: `/` → `/social-media` (or `/welcome` until the first brand exists).
  `/welcome`, `/brands`, `/settings`, `/plans`, `/agency` (Agency).
- Any other path is sent to the same path on the main site (the server answers 302 in production).

## Launch checklist

- [ ] DNS + tunnel for `social.constructhub.us`.
- [ ] Google Cloud redirect URIs (above). Check `OAUTH_HOSTS` if it is set in `.env`.
- [ ] `APP_URL` is `https://constructhub.us`.
- [ ] Networks are open to customers (`SOCIAL_NATIVE_PUBLIC` / `SOCIAL_NATIVE_PUBLIC_NETWORKS`), and
      `SOCIAL_NETWORKS` in `shared/social-site.ts` lists exactly the ones customers can connect.
- [ ] Stripe trial-ending reminder email on.
- [ ] Deploy, then one test purchase per plan with a real card; check the row in `social_subscriptions`.
- [ ] Connect one account of each network from the social host (exercises the hand-off).
- [ ] Owner read of the landing and pricing copy (the screenshots on the landing were taken on the
      social host, on a fictional sample brand).
- [ ] Search Console property + sitemap.

## Not done yet

- **Brand logo and timezone** at brand creation. The logo goes through the Media Library, which is not
  part of the product; the timezone is an Auto mode setting (Pro and up).
- **Agency team page** (`/agency` on the social host) is the main site's agency page as it is. Its
  wording talks about Google locations and it links to main-site pages.
- **Emails** sent to a social-host sign-up (verify, welcome, receipts) are ConstructHUB's. The welcome
  email describes the contractor tools.
- **Connected-accounts cap** counts accounts connected through ConstructHUB's own apps. Accounts on an
  Outstand connection are not counted.
- **Trial-ending notice**: Stripe's, not the app's (see Billing).
- **Screenshots**: the landing page shows real screens of the social host taken on a fictional sample
  brand (`client/public/feature-shots/socialSuite-*`).
- **Signed-in pages**: `e2e/social-product.spec.ts` walks them against the dev server on the social host
  (sign-up → verify → plan picker → welcome → brand → every suite view). Checkout, the webhook and the
  OAuth hand-off have unit tests but have not been run against Stripe or a network.

# YouTube as a composer destination — ConstructHUB Direct

Owner order: November 14, 2026. Adapter `youtube` in `server/social/native-youtube.ts`, plugged into
`server/social/native-nets.ts` / `native.ts`. It sits beside the YouTube panel (Social Media → Accounts →
YouTube, `server/youtube/customer-*.ts`, one channel per ConstructHUB account, publish now), which is
unchanged. Here a channel is an ordinary connected account of **one business / workspace** — so one
person can connect a different channel per business — and a post with one video is posted or scheduled
to it from the composer like any other network.

Nothing here has run against Google yet: the calls are checked against a fake Google in
`server/social/native-youtube.test.ts`. The audit and verification story is `docs/youtube/AUDIT-PACK.md`.

## 1. Switching it on (owner)

1. Google Cloud Console → APIs & Services → Credentials → the OAuth client ConstructHUB signs in with
   (`GOOGLE_CLIENT_ID`) → **Authorized redirect URIs** → add, for every host in `OAUTH_HOSTS`
   (`server/site-context.ts`) customers use:
   `https://constructhub.us/api/social/native/youtube/callback`
   (the panel's `/api/social/youtube/callback` stays as it is).
2. Server `.env`: `SOCIAL_YOUTUBE=on`, restart. `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are already
   there. Without the switch YouTube does not appear under Connected accounts (so an unregistered
   redirect can't strand a customer on Google's error page).
3. Like the rest of ConstructHUB Direct it shows to platform admins and `SOCIAL_NATIVE_EMAILS` only,
   until `SOCIAL_NATIVE_PUBLIC=true` or `SOCIAL_NATIVE_PUBLIC_NETWORKS` lists `youtube`.
4. Optional, **changes the consent screen**: `SOCIAL_YOUTUBE_MANAGE=on` adds
   `https://www.googleapis.com/auth/youtube.force-ssl` to the consent (Google words it as managing the
   YouTube account). With it, a connected channel's videos can be deleted and its comments read,
   answered and deleted from ConstructHUB; without it those say "in YouTube Studio". Channels connected
   before the switch keep working and gain it when they reconnect. Add the scope to the audit pack's
   table (section 4) and to the OAuth verification before switching it on for customers.
5. Limits are the panel's: `YOUTUBE_CUSTOMER_DAILY_UPLOADS` (default 5 per account per Pacific day) and
   `YOUTUBE_PROJECT_DAILY_UPLOADS` (default 90 for the whole Google project). Composer uploads count in
   the same `youtube_upload_daily` rows as the panel's and the company channel's.

## 2. Authentication

- Consent: `consentUrl()` of `server/youtube/client.ts` with `CUSTOMER_SCOPES` (`youtube.upload`,
  `youtube.readonly`), `access_type=offline`, `prompt=consent select_account`,
  `include_granted_scopes=false`. The redirect is built with `oauthBaseUrl(req)`, kept with the one-use
  state in the session and sent again at the exchange.
- Exchange: `completeConnect({ anyChannel: true })` — the channel of the Google account that was
  picked is the one connected. Stored in `social_native_accounts` (api `youtube`, external id = channel
  id, tokens encrypted with `GBP_TOKEN_KEY`), one row per tenant (`chu<user>b<business>`) and channel.
- The access token (1 hour) is renewed with the refresh token within its last 10 minutes; `invalid_grant`
  marks the account Reconnect needed.
- The connect card shows YouTube's terms sentence ("By connecting YouTube, you agree to be bound by the
  YouTube Terms of Service …"), as the panel does.
- Disconnect deletes the rows and revokes the grant at Google — **unless** the same person still has a
  channel on another business, in the YouTube panel, or the grant is the company channel's: revoking
  one refresh token kills every token that Google account gave this app (the 2026-10-12 incident).

## 3. Posting

- Exactly **one video** (MP4 / MOV) and nothing else; the post text is the description (≤ 5,000, no
  `<` `>`); the destination's **title** (1–100, no `<` `>`); **tags** optional (comma separated, ≤ 30,
  ≤ 500 characters); **who can see it** (private by default, unlisted, public).
- Two answers are required of the customer and never defaulted — same wording and controls as the
  panel: **made for kids** (yes / no) and the box "I confirm this video complies with YouTube's
  Community Guidelines and that I own the rights to it …". Post / Schedule stay disabled without them
  (a draft can wait); the server refuses to queue the post (`createPosts`) and, last, to send it
  (`youtubePlan`).
- Sending (the Social queue's worker, at the scheduled time): one slot of today's allowance is taken
  (refunded if the file could not be read); the video is streamed from its address to a temp file on
  disk (pinned public DNS, 250 MB at most — never held in memory) and sent with resumable
  `videos.insert`, category 22 (People & Blogs) as the panel sends. Result
  `https://www.youtube.com/watch?v=<id>`.
- Afterwards the post waits as `yt_processing` and YouTube is asked for the video's status on the
  panel's ladder (1, 2, 5, 15 minutes, 1 hour, 6 hours — each look costs quota): `processed` →
  Published; `rejected` / `failed` → Failed with the panel's sentence; after the last look it is shown
  as published (the video is on the channel).
- A vertical video of 3 minutes or less is a Short on YouTube's side; nothing special is sent.

## 4. Stats, comments, deleting

- Account: subscribers (hidden counts stay empty), views, videos — channel totals
  (`channels.list part=statistics mine=true`). Post: views, likes, comments (`videos.list
  part=statistics`). Both work with `youtube.readonly`.
- With `youtube.force-ssl` granted: comments (`commentThreads.list`), a comment as the channel
  (`commentThreads.insert`), a reply (`comments.insert`), deleting a comment (`comments.delete`) and
  deleting the video (`videos.delete`). A comment is acted on only after YouTube confirms it is on that
  video. Hiding a comment is left to YouTube Studio.

## 5. To confirm before customers use it

- A real connect / upload / status round trip (redirect URI registered, quota available).
- The privacy policy's YouTube section (4.3) and the audit pack describe the panel; add one sentence
  that videos can also be scheduled from the composer and that a channel can be connected per business.
- The upload allowance is checked when the post is **sent**, not when it is scheduled: a post scheduled
  for a day whose allowance is used up fails with that sentence.

# Changelog

All notable changes to Upsome will be documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/)
Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html)

---

## [Unreleased]

## [0.39.1] - 2027-01-01

### Fixed

- Compose keeps the newest text of an unfinished post after a reload, Back or Forward in Chromium, Firefox and WebKit, and after a submission that the server did not store. <!-- docs: none, restores the behavior described for 0.38.1 -->

## [0.39.0] - 2027-01-01

### Changed

- Upsome is the new name of PostStack. Existing installations, API keys, webhooks and licenses keep working. Docker images are published under both names in `ghcr.io/jurczykpawel` (`poststack`, `poststack-worker`, `upsome`, `upsome-worker`). <!-- docs: README.md docs/domain-glossary.md -->

## [0.38.1] - 2027-01-01

### Fixed

- E-mail addresses in dashboard views that load without a full page reload stay readable behind Cloudflare Email Address Obfuscation. <!-- docs: none, response header only, no setting to change -->
- Compose restores unfinished posts after Back, Forward or reload. Other dashboard forms keep displayed choices and saved values in sync. <!-- docs: none, restores existing form behavior after browser navigation -->
- Overview on a PRO plan without Replies says that manual replies need a plan that includes Replies, instead of asking to upgrade to PRO. <!-- docs: none, corrects a hint, plans and features are unchanged -->
- The HTTP server library `@hono/node-server` is updated to 2.1.13. <!-- docs: none, dependency update, no setting or behavior to document -->

## [0.38.0] - 2026-12-31

### Added

- Serve API and MCP on additional addresses with `ADDITIONAL_APP_ORIGINS`. <!-- docs: docs/DEPLOY.md -->

### Fixed

- The submit button in Compose shows "Scheduling…", "Publishing…" or "Creating…" from the click until the answer arrives. <!-- docs: none, button label while waiting only -->
- Inbox keeps text typed while a reply is sending and shows the unsent reply alongside any error if the draft changed. <!-- docs: none, restores expected reply box behavior without changing the workflow -->
- Queue and Content keep newer post edits and show the draft from an outdated tab for copying. <!-- docs: none, existing edit forms now handle conflicting saves -->

## [0.37.0] - 2026-12-31

### Added

- Keep a provider's registered OAuth callback address when the instance moves with `OAUTH_CALLBACK_ORIGINS`. <!-- docs: docs/DEPLOY.md -->

### Fixed

- The Compose schedule field has a screen reader label, and locked channel descriptions are easier to read in both themes. <!-- docs: none, accessible name and contrast only -->
- In Safari, dropdowns opened with a click now respond to arrow keys, Enter and Escape. <!-- docs: none, keyboard handling only -->
- Content cards: when an article URL is refused, the cursor goes to the Article URL field instead of Description. <!-- docs: none, focus position only, no documented behaviour -->
- Deleting content while rescheduling a post no longer causes a server error. <!-- docs: none, existing scheduling and deletion behavior is unchanged -->
- Inbox: a held reply whose sending starts while old held replies are being expired keeps its real state instead of being marked expired. <!-- docs: none, corrects a rare wrong state that no document describes -->
- Fresh installations can queue manual replies before the worker starts, and health checks now verify queue readiness. <!-- docs: README.md docs/DEPLOY.md src/lib/api/openapi.ts -->
- Inbox shows a failed private reply and the reason when a platform refuses an automatic reply to a comment. <!-- docs: none, restores existing Inbox failure reporting -->
- Removing a YouTube channel keeps Google access when any connected YouTube or Gmail channel or the removed channel lacks a Google account ID. <!-- docs: README.md src/server/ui/public-site/locales/en.ts -->
- TikTok comments keep arriving when one workspace disconnects its last account while another connects with a key that gives access to several TikTok accounts. <!-- docs: none, restores existing comment delivery during concurrent channel changes -->
- When you use a key that gives access to several TikTok accounts, available accounts connect and you see which ones were skipped. <!-- docs: src/lib/api/openapi.ts -->

## [0.36.0] - 2026-12-31

### Changed

- TikTok Direct Post now shows the applicable disclosure label, visibility guidance and consent wording. The standard homepage and About page identify the app developer. <!-- docs: README.md -->

## [0.35.0] - 2026-12-30

### Changed

- Publishing or scheduling a TikTok Direct Post from a Content card now asks for your confirmation: the card shows who can view it, the commercial content disclosure and TikTok's policies, with an unticked box to confirm. <!-- docs: README.md -->
- API and MCP integrations: `PATCH /api/v1/posts/{id}` now returns 422 and changes nothing when it alters the files, settings, AI label or publish mode (inbox to direct) of a scheduled or held TikTok Direct Post without `tiktokConsent: true`. Changing only the text, time or notes needs no consent. <!-- docs: src/lib/api/openapi.ts README.md -->

### Fixed

- Queue: when a post starts publishing before you save its new text, the text you typed is shown in the panel so you can copy it. <!-- docs: none, corrects an error state that no document describes -->
- On a phone, a message no longer covers the buttons in an open details panel, for example Cancel post in Queue. <!-- docs: none, only the place of the message changed -->
- Edit of a post in Content puts the keyboard focus in the description. <!-- docs: none, keyboard focus only -->

## [0.34.0] - 2026-12-30

### Changed

- A post that was not sent can be corrected with Edit, in Content, in Queue or through the API, and then sent again with Retry. <!-- docs: src/lib/api/openapi.ts README.md -->
### Fixed

- Removing a YouTube channel no longer revokes Google access while the same Google account is still connected elsewhere on the instance, for example as Gmail in another workspace. Channels connected earlier get this protection after you reconnect them. Connecting YouTube without granting the YouTube permissions now says what to tick. <!-- docs: README.md docs/DEPLOY.md -->
- Connecting Gmail or YouTube while a YouTube channel of the same Google account is being removed no longer leaves a channel that shows as connected but does not work: if Google has withdrawn the access, you are asked to connect again. <!-- docs: none, README and docs do not describe a connection made during a removal -->
- When a platform accepts a post but its answer gets lost, the post says that the platform did not confirm it and that you should check there first, instead of being shown as failed. An automatic Story in the same situation is not sent a second time. <!-- docs: none, the unconfirmed state and its handling were already documented -->
- A long Instagram Story sent again after an interruption continues after the last part Instagram confirmed and keeps your corrected text, and an interrupted attempt no longer overwrites the result of a newer one. <!-- docs: none, how Retry works is unchanged -->
- A post edited at the very moment it is being published is not sent in its old version: you are asked to check it and publish it again. <!-- docs: src/lib/api/openapi.ts -->
- When Queue refuses a changed text, for example an empty or too long one, the list, the panel and what you typed stay on the screen. <!-- docs: none, corrects an error state that no document describes -->
- Canceling a Story that is partly published warns that publishing the post again would repeat its first part. <!-- docs: none, the API description already says it and the dashboard now does too -->
- Clearing a YouTube or TikTok option, or the AI disclosure, on a planned post now also removes it from what is published. <!-- docs: none, the fields and the API are unchanged, only the stale value is gone -->

## [0.33.1] - 2026-12-30

### Fixed

- When a post is refused because its file does not fit the chosen type, the file is no longer saved to the media library. <!-- docs: none, the refusal and its message are unchanged -->
- A held post on the Content page shows why it is waiting, for example that its channel is paused. <!-- docs: none, the reason was already shown in Queue -->
- The question before removing a channel says what happens to its conversations. <!-- docs: none, only the text of the question changed -->
- Inbox: a comment processed with a delay, for example after a restart, is shown at the time it was sent, and an older comment no longer moves a conversation up or reopens it. <!-- docs: none, comments now follow the same timing as direct messages -->
- Inbox: a new message or comment appears in the open list by itself, without reloading the page. <!-- docs: none, the list was meant to work this way -->
- Statistics: when one channel fails, the others are still updated, and the channels that have waited longest go first. <!-- docs: none, internal scheduling -->
- Instagram alternative text in Compose and Edit takes up to 1000 characters also when it has emoji, the same as the API and Instagram. <!-- docs: none, the documented limit is unchanged -->
- Compose and Edit say at once that a trial reel cannot have collaborators, also for a draft. <!-- docs: none, the rule is already in the API description -->
- After Save or Cancel in the Edit form of a post, keyboard focus returns to its Edit button. <!-- docs: none, keyboard focus only -->

## [0.33.0] - 2026-12-29

### Added

- Instagram: invite up to 3 accounts as collaborators on a post (PRO), add alt text to images and publish a reel as a trial reel. Set them in Compose, when editing a saved post or through the API. When an invited account is also connected to your PostStack through Facebook Login, PostStack accepts the invitation for you, and Queue, Content and the API show who accepted. With Instagram Login, accept in the Instagram app. <!-- docs: README.md src/lib/api/openapi.ts -->

### Fixed

- The “Default first comment” field on a channel page looks like the other fields in both themes. <!-- docs: none, only the look of the field changed -->

## [0.32.1] - 2026-12-29

### Fixed
- A post with one video is published on X again, and Compose counts its caption toward the 280 limit. Before, the post was saved but not sent, with the message “unsupported format”.
- On a phone, a list with long options, such as “Response” in Rules, stays inside its form.

## [0.32.0] - 2026-12-29

### Changed
- X posts and first comments count toward the 280 limit the way X counts them: every link is 23 characters and an emoji is 2. On Threads a simple emoji counts as 1, and a joined one (a flag, a family) as the characters it is made of. Compose, the saved first comment of a channel and the API share the same count.
- A post whose file cannot be sent to the platform is marked as failed, with the reason and the usual alert, after at least 10 attempts and 24 hours past its planned time. Before, it was retried without an end. Retry starts a new series.

### Fixed
- An open dashboard page no longer refreshes with the content of an account signed in later in another tab.
- The “More actions” menu of the lower rows in a short Queue list is no longer cut off, so “Cancel post” can be reached.
- The inbox list no longer misses a refresh that arrives right after the list was redrawn, for example after you send a reply.
- A post that takes long to send is no longer shown as unconfirmed while it is still being sent.
- A dropped connection while a video is uploading to LinkedIn is now retried automatically instead of leaving the post unconfirmed.
- A Threads post refused at the last step, for example by a rate limit, is published once the limit passes instead of staying in progress. New Threads posts have a link to the live post.
- Compose checks the size of a file before uploading it and stops an upload that makes no progress for 30 seconds, with a message that names the likely reason.
- The inbox shows the latest comment of a thread in its preview instead of the first one.
- Channels that only publish, such as Discord, no longer show the inbox link and conversation counters.
- Compose says that TikTok takes no documents instead of showing an empty player.
- Compose suggests a first comment that fits the channel, shows Automations only when a selected channel has them, and names the page and size limit of a PDF post.
- “Last error” on a post updates together with its status after an action, and a post that needs attention shows “Open to fix” on the content page.
- “Attempts” on a post shows how many times it was tried, without a limit of 5 that did not apply.
- A first comment that waited on a paused channel for longer than its access lasts is sent with renewed access, instead of asking you to reconnect the channel.
- On a phone the “More” menu marks the page you are on.

## [0.31.0] - 2026-12-28

### Added
- The automatic first comment (PRO) now works on Threads, as a reply to your post of up to 500 characters. If Threads publishes your post without returning its ID, the comment is skipped and the post says why. Connecting asks for the same permissions as before; **Allow comments on Threads** on the channel page adds `threads_manage_replies`, and reconnecting keeps it.
- The automatic first comment (PRO) now works on X: it is posted as a reply to your post. X charges the app owner for each one, and more when it contains a link. An X comment longer than 280 characters is refused before publishing; a saved channel default that is too long leaves the post as it is and reports why the comment was not posted.
- LinkedIn: publish a PDF as a scrollable document from your profile or Company Page. Choose the “Document (PDF)” type, pick a PDF from your library or computer and give it a title. PDFs up to 100 MB and 300 pages; the media library also accepts them through the API, with an optional file name.

### Fixed
- A post whose publication the platform did not confirm is published again only when you choose Retry: pausing and resuming its channel no longer sends it.
- Retry pressed on a page that is out of date is refused with a message to refresh the list.
- A video or PDF from the library can no longer be used as a cover (422).
- An X post that X accepted without returning its ID is shown as unconfirmed instead of failed, so Retry warns about a possible duplicate.
- Published LinkedIn posts now have a link to the live post, including posts published earlier.
- A dropped connection while a picture or PDF is uploading to LinkedIn is now retried automatically instead of leaving the post unconfirmed.
- A post whose publication the platform did not confirm can no longer be canceled and sent back to the plan, in the dashboard or through the API (409). Check the platform, then retry it (this can publish it twice) or delete it from PostStack.
- A very long word no longer makes the content page scroll sideways.
- A wrong Discord webhook address is now reported right under the field.
- A Discord channel that needs reconnecting has a Reconnect button at the top, the setup steps explain how to create a webhook, and channels without an inbox no longer show AI reply settings.
- An emoji now counts as one character toward Discord’s 2,000 character limit.
- A published post whose picture was imported from a URL now shows that picture in its preview.

## [0.30.0] - 2026-12-28

### Added
- PRO workspaces can schedule text, images, videos and mixed media for Discord text channels using a channel webhook. Health checks pause publishing if the webhook moves to another channel.

### Changed
- Integrations that send unknown top-level fields when creating or updating webhooks now receive HTTP 422. Use `event_types` instead of `events`.

### Fixed
- Compose now stops you before publishing or scheduling text that is too long for one of the selected channels, and names the channel. If a post still cannot go out, the content page says so instead of staying silent.
- The inbox now tells you when a channel was removed before you start typing a reply.
- If an automatic Story loses access to your account, you’ll get one alert asking you to reconnect the channel. A Story held for up to 24 hours is published once the channel works again; an older one is not.
- An automatic first comment held while a channel was unavailable is now posted once the channel works again, if it waited no longer than 24 hours.
- Retrying a message after a channel error no longer sends a second copy if another attempt already delivered it.
- Reconnecting a channel now puts held posts back on the schedule. Overdue posts publish immediately. When a Meta token or OAuth login covers multiple accounts, other paused or disabled channels stay that way until you select Resume or Enable. Syncing or reconnecting a managed connection keeps paused and disabled channels in their current state.
- Pressing Enter after an account switch closes the warning and keeps your draft. Reaction details now say when names were removed. Insights explains which platforms support statistics, and removing a channel tells you what happens to past statistics.
- Managed connections now skip accounts already connected in another workspace so your other channels keep working.
- Posts held during a channel interruption now resume if the first recovery attempt fails.
- If a channel is removed or becomes unavailable before we can confirm publication, we now ask you to check the platform so the post won’t be sent twice.
- Health checks now keep posts on hold until the channel’s token is confirmed working, including the Instagram messaging token when present. Health checks and token refreshes now leave manually paused or disabled channels in their current state.
- Reconnecting a channel now keeps it connected even if an earlier token check, refresh, send or poll finishes later. Posts and messages held during reconnect now resume automatically.
- Compose hides media inputs for text posts and wraps long words in every channel preview.
- Canceled posts stay canceled when a channel goes offline during publishing.
- The alert for a message or Story that could not be sent, and the notice after choosing accounts to connect, no longer promise another automatic try when there will be none.
- Connecting a LinkedIn profile or Company Page now refreshes the same member’s linked channels in the workspace. Check health also detects expired LinkedIn tokens.
- YouTube comments, replies and access checks now work with channels connected through either configured Google app.
- YouTube and Gmail channels now show “Needs reauth” and send one alert when Google rejects a refresh token.
- The hourly channel check now flags LinkedIn profiles and Company Pages for reconnection when LinkedIn rejects their access token.
- Returning to an Inbox conversation with the browser Back button restores the unsent reply for the same account.
- When access to a channel cannot be renewed, or a post's media cannot be read, on every attempt, the post is now shown as failed with the reason and you get the usual alert, instead of staying scheduled and never going out.
- LinkedIn: a post with several photos now publishes all of them, in the order you chose, from both the API and Compose. A list with more than 9 photos, or with photos and video together, is refused with a message instead of being cut to the first file.
- Insights keeps saved readings visible when YouTube or Instagram needs a new sign-in. Links to unsupported platforms now explain which channel to choose.

## [0.29.0] - 2026-12-25

### Added
- Facebook: you can now publish a Page post with text only, or text with a link. The first address in the text gets a link preview. A post you mark as a photo or video still asks for the file.

### Changed
- LinkedIn: text and photo posts are now published through LinkedIn's current posting interface.
- Facebook: descriptions of photo, carousel and text posts can now be up to 20,000 characters (reels stay at 2,200), and the Compose counter shows these limits.

### Fixed
- LinkedIn: brackets, asterisks, underscores, "@" and similar characters in a description now appear as you typed them, and #hashtags stay clickable.
- LinkedIn: a video is posted only after LinkedIn has processed it (where LinkedIn lets the channel check this), and a video it cannot process is shown as failed with the reason.
- LinkedIn: when LinkedIn accepts a post but does not confirm which post it created, it is no longer marked as failed; check LinkedIn before sending it again.
- When a platform has a temporary outage, you now see which one it is instead of "upstream 503", and whether PostStack will try again on its own.
- Going back to a dashboard page after a different account signed in now loads that page fresh.

## [0.28.1] - 2026-12-25

### Fixed
- API: deleting a scheduled post now also cancels its publication, and a post that is being published cannot be deleted until it finishes.
- YouTube: a video due when the channel's access was about to expire now goes out on time, and if access cannot be renewed the post shows why.
- Insights: while the first collection waits after a request limit or an unanswered request, the page now says why and when the next attempt will be, instead of promising a few minutes.
- Inbox: if your PRO license or the reply window runs out while you are typing, clicking "Send" now keeps your text on screen so you can copy it.
- A video sent as an image post (except to YouTube), or an image sent as a video, is now refused right away with a message that says which content type to use, instead of failing on the platform.
- Carousel limits are now explained with the same words everywhere, and a Carousel you choose in Compose stays selected after you add the first file.

## [0.28.0] - 2026-12-25

### Added
- API: `GET /api/v1/channels/{channelId}/insights/posts` lists the stored results of Instagram posts and Reels, newest first or sorted by one number (PRO, `stats:read`).
- Insights: a "Posts" tab lists Instagram posts and Reels with their numbers since publishing, sortable by any of them, with a link to each post (PRO).
- Insights: a YouTube channel shows its latest subscriber and view totals and each video's views, likes and comments since publishing (PRO).

### Changed
- YouTube: square and vertical videos up to 3 minutes can now be published as Shorts.

### Fixed
- An expired session now keeps the page and the typed text when you save, and asks you to sign in again in a new tab.
- On a phone, messages now appear mid-screen and no longer cover the reply box or the Send button.
- Newly added videos that are rotated by their metadata, such as portrait phone recordings, are now measured as they are displayed.
- Auto-Story in media mode now checks a rotated recording by its displayed size, so a portrait phone recording can be published as video.
- Compose and the API now say in plain words how many photos or videos a carousel needs.
- Insights now collects each day's numbers shortly after the platform's day changes, so the 7 and 30 day Reach totals are no longer missing for most of the day.
- Deleting a contact now also removes its queued echo, receipt and post-reaction jobs, and records the contact id in its stored form.
- Deleting a contact now also removes that person's name and id from post reactions, while the reaction totals stay the same.
- Insights: while the newest Reach total has not arrived yet, the card shows the last full period of the same length with its dates instead of a dash.

## [0.27.26] - 2026-12-25

### Changed
- API: `POST /api/v1/contacts` now refuses unknown fields with 422 naming each one, instead of ignoring them.

### Fixed
- Content now shows whether a draft's posts are scheduled, published or need attention, and its status filter matches.
- Settings → License and PRO features no longer hang when the license server does not answer.
- A dashboard tab opened before you switched accounts or workspaces now saves nothing and asks you to reload the page.
- The bundled nginx now accepts media uploads up to 4 GiB; existing installations need the new `docker/nginx.conf`.
- A media upload that takes longer than 5 minutes is no longer cut off; the app now allows one hour.
- A reply that fails because its channel was removed or disabled between retries now gives that as the reason.
- Queue says when a waiting post's channel was removed, and removing a channel tells how many scheduled posts will not be published.
- Compose: the carousel type label now follows the media limit of the selected channels.
- A reply that cannot reach the platform now says "Could not connect to the platform." instead of a technical network error.
- Deleting a contact now removes exactly that contact's queued jobs.
- The Inbox reply box now shows that a send is in progress, keeps keyboard focus afterwards, and refreshed times no longer flash in UTC.
- API: a request body that is not valid JSON is now reported as such.

## [0.27.25] - 2026-12-25

### Fixed
- The delivery alert for a temporary error now goes out only when the last try fails, not before an automatic retry that may still deliver the message.
- A reply that cannot go out because its channel is gone now says "The channel was removed or disabled." instead of showing an internal id.
- A reply or comment cut off while being sent now shows "Delivery unknown" after about 15 minutes instead of about 4 hours.
- A send cut off by a restart now shows "Delivery unknown" and raises one delivery alert also when a background cleanup is what finds it, including a resumed message that stayed "Held" and sends without a conversation entry, which stay in your recent sends. An interrupted first comment reports its event once.
- Overview: the Failed and Held tiles say "1 post" and "1 reply" instead of "1 posts" and "1 replies".
- AI providers: when the model list, a connection test or saving a provider fails, the message now says why, for example that the API key is invalid.
- MCP sign-in: on an instance without API access, the page now offers a way back to the app, which is told that access was denied.
- Inbox: in an open conversation, "Needs reply" now disappears and comes back on its own, without reloading the page.

## [0.27.24] - 2026-12-25

### Fixed
- When the platform does not confirm a send in time or the connection drops, it is not repeated automatically: the delivery shows as unknown and you decide whether to send again. This also covers a send cut off by a restart: you get the delivery alert, and unclear replies count as failed on Overview.
- A reply sent again after its conversation entry was removed now appears in the conversation.
- A conversation leaves "Needs reply" when the platform's copy of your reply arrives first.
- Inbox: a reply you send now appears in the conversation right away as "Sending…" and turns into the sent, held or not delivered message, instead of showing up only after the platform answers.
- MCP sign-in: an app that sends an optional setting such as `scope` with no value can now connect.
- Content: when there is nothing to publish, the message now also covers posts that are already scheduled.
- Content: a post whose channel was removed no longer offers "Reschedule", and the page says why.
- Queue: a post whose channel was removed no longer offers editing its text, and the API answers that the channel was removed.
- Content: rescheduling a whole content item at the same moment as one of its posts now answers both requests.

## [0.27.23] - 2026-12-25

### Fixed
- Publishing: a post whose channel was removed can no longer get a new time; Queue no longer offers "Reschedule" for it and says the channel was removed, and the API answers 409.
- Overview: "Needs attention" now counts the same posts as Queue, including those of removed channels.

## [0.27.22] - 2026-12-24

### Added
- Privacy and Terms pages: when YouTube is configured, they describe how YouTube data is used and link to Google's policies.

### Changed
- API: creating a post, content or rule with an `Idempotency-Key` already used for a different request body is now refused with 422 `idempotency_key_reused`, instead of returning the first object.

### Fixed
- Publishing: the reason a media file could not be used now shows its name as you wrote it, such as `zażółć.jpg`, instead of percent codes.
- Queue: "Publish now" or "Retry" from a page opened before the channel was removed now says so and leaves the post as it was, instead of reporting success.

## [0.27.21] - 2026-12-24

### Changed
- API: sending a reply with an `Idempotency-Key` already used in that conversation for different text is now refused with 422 `idempotency_key_reused`, instead of answering that it was queued.
- YouTube: removing a channel now also revokes PostStack's access in your Google account, except when the workspace has a Gmail channel (Gmail keeps working) or the same YouTube channel is still connected.

### Fixed
- Channels: a paused or disabled channel is no longer described as needing reconnection by the health check, the reason on a held post or the Disable confirmation.
- Inbox: an approved or automatically sent reply to a comment that is no longer stored, such as an old YouTube comment, now appears in the conversation, and an empty YouTube comment thread no longer suggests starting a direct message.
- Queue: a scheduled or held post whose channel was removed no longer offers "Publish now"; "Cancel post" stays.
- AI provider dialog: after choosing a model with Enter or Space, keyboard focus returns to the Model field and the list stays closed.
- Publishing: when a post cannot use one of its media files, the reason now names the file or its address and says what went wrong, instead of showing an internal identifier.
- Publishing: a brief database error while a post's media is read no longer fails the post for good; the post is tried again.

## [0.27.20] - 2026-12-24

### Fixed
- Inbox: on a phone, the reason a reply was not delivered now wraps inside the conversation instead of running off the screen.
- Inbox: when Facebook or Instagram refuses a reply, the reason under it is now the readable message instead of the raw response.

## [0.27.19] - 2026-12-24

### Added
- Inbox: a comment on a YouTube video published outside PostStack shows the video's full title and the name of your channel that published it.

### Changed
- API: creating, updating and enrolling in sequences now refuse unknown fields with 422 naming each one, instead of ignoring them.
- YouTube: comments and data about their authors are kept for 30 days, and are erased within 7 days after a channel is removed or its access is revoked.
- AI logs are now deleted together with their conversation, on every platform: erasing a contact, history retention and channel data cleanup remove them too. The upgrade also removes draft logs left behind by conversations deleted earlier.
- Licenses are always verified with the official seller. The `LICENSE_JWKS_URL`, `LICENSE_REVOCATION_URL` and `SELLF_JWKS_FALLBACK` settings are no longer used, and you can remove them from `.env`.

### Fixed
- AI provider dialog: an open model list no longer makes the first press of a button below it get lost; the list stays open while you move through it with the keyboard, and stays closed when it finishes reloading late.
- The page header now shows only the section name, such as Inbox or Settings; the product name stays in the browser tab title.
- Inbox: a held reply that waited too long for its channel to be reconnected now shows as not delivered instead of sent.
- Inbox: text typed in the reply field stays there when the conversation refreshes, for example after Generate reply or Reject, and only sending it empties the field.
- Content: when several channels of a brand match a platform, the message now says so and asks you to pick one in Brands.
- Buttons with an icon, such as "New post" and "Retry", no longer draw a dark box around the icon.
- Channels: Resume and Enable in the dashboard now make the channel active and send what was waiting for it, the same as the API.
- Command palette: every Settings page, such as API keys or License, can be found by its name.
- Inbox: a manual public reply to a comment that could not be sent now stays in the conversation as failed, with the reason.
- Inbox: sending a failed direct message again with the same `Idempotency-Key` now updates its entry in the conversation instead of adding a second one.
- Inbox: a manual public reply to a comment waiting for a channel to be reconnected now shows in the conversation as held.
- Content: saving a description that can no longer be changed, or that the platform does not accept, now says why and keeps the text you typed.
- Dashboard: a page animation skipped by the browser no longer leaves an error in the console.
- Problem alerts: a post that fails to publish now sends a `delivery_failed` alert.
- Settings: the AI provider status on Integrations now updates as soon as you connect or remove a provider, without a page reload.
- Queue: row actions such as "Cancel post" are no longer cut off at desktop widths, and "Retry" is not offered for a post whose channel was removed.
- Confirmation dialog: the second click of a double click no longer reaches the page underneath, so the action finishes and its message appears.
- YouTube: access revoked on a paused or disabled channel now also erases its data within 7 days.

## [0.27.18] - 2026-12-24

### Changed
- API: creating or updating posts and content now answers 422 to unknown or read-only fields and names each one, instead of ignoring them. Check integrations that send extra fields.
- YouTube: when many channels are connected, channels without a comment in the last 7 days are checked for new comments less often (as rarely as every 4 hours), to stay within the daily API quota. Channels with recent comments are still checked every 15 minutes.
- Webhooks: custom headers now belong to one server. Changing the protocol, host or port of an endpoint or the alert webhook asks for the headers again (API: 422 on `headers`; `{}` clears them). Changing only the path keeps them. Both forms can also remove saved headers.
- API: a message that PostStack processes late now has the time it was sent in `created_at`, not the time it was processed. The conversation shows the same time.
- Posts: when a channel is removed before a scheduled post goes out, the post now shows `failed` and sends the `post.failed` webhook, like any other failed publish. Before, it stayed `scheduled`.

### Fixed
- Inbox on the free plan: Done, Reopen and the auto-replies switch now show that they need PRO before you click, and the hint in the reply box is fully visible on phones.
- Webhooks: on phones each connected account shows as a card, so Fix and Re-apply stay on screen.
- Replies: two requests with the same Idempotency-Key at the same moment now send one message. Before, both could be sent.
- Sequences: on a phone, each sequence is shown as a card with all its buttons on screen.
- Media from a URL: when the first address of a site cannot be reached, the next one is tried.
- Brands: a missing channel is described with the platform and brand names you see in the panel, and says where to map one.
- Contacts: on a phone the e-mail is shown once.
- Connecting an app: the consent screen names the workspace also when you have only one.

## [0.27.17] - 2026-12-24

### Fixed
- Errors: when the database fails, API answers, the panel, alerts and history now show one short message; the details are in the server log.
- Server logs: database errors now show the query and the cause in a shorter form.
- Problem alerts: a refused setting (for example a private address) is now shown in a red error box instead of the green success box.
- Content: a saved draft now shows its caption, and a draft without any channel posts has a "Continue in Compose" button. A continued text draft starts with only the channels that take text posts turned on.
- Backups: the backup command in the README and the deployment guide could write an empty file and still report success. If you copied it into a script or a scheduled job, replace it with the new one and check your existing backups as described in `docs/DEPLOY.md`, section 4.
- Upgrade page: the text no longer says that the inbox is part of PRO; on the free plan you can read it.
- API: publishing a post with a field it does not know (for example `scheduledAt` instead of `when`) now answers 422 naming the field. Before, the field was ignored and the post could be published right away. Check your integrations if they send extra fields.
- Content API: an unknown `contentType` is now refused with the list of supported types, instead of being saved.
- Telegram "Publish to": a channel the bot is not in now tells you to add the bot as an administrator, and a Telegram rate limit tells you when to try again.
- Contacts API: importing a contact with a NUL character in its text now says "Text must not contain NUL characters." instead of returning the database error.
- Webhooks: an address with a user name or password in it is now refused (they were never sent); use an `Authorization` header. Passwords in addresses saved earlier are hidden.
- Compose: a new Text type lets you publish a post without media to channels that support it (for example Telegram).
- Sign-in: opening a bookmark or an e-mail link while signed out now takes you to that page after you sign in, instead of the inbox.
- Registration: creating an account from a link or while connecting an app now takes you on to that page instead of the inbox.
- Sign-in: if you are already signed in, the sign-in and registration pages take you straight to the panel instead of showing the form again.
- Insights: a requested refresh starts right away also when the clock of the app server runs slightly ahead of the database clock; before, it could wait for the next scheduled check.

## [0.27.16] - 2026-12-23

### Security
- Updated the `hono` web framework to 4.13.28 and `domutils` to 4.1.2, which include upstream security fixes.

## [0.27.15] - 2026-12-21

### Fixed
- Channels: Facebook pages and TikTok accounts show their @handle next to the name (Facebook page username, TikTok creator username) instead of only the numeric id. Channels connected earlier get it filled in by the hourly channel check; a page without a username keeps showing its id and is asked again at most once a week.

## [0.27.14] - 2026-12-21

### Fixed
- Channels: a YouTube channel shows its @handle next to its name (card and detail page) instead of only the channel id. Channels connected earlier get their handle filled in automatically within about 15 minutes of the upgrade; a channel without a handle keeps showing its id and is asked again at most once a week.
- Channels: reconnecting a channel whose platform returns no handle keeps the handle stored before.
- Connect pages: the personal account option keeps its @handle.

## [0.27.13] - 2026-12-21

### Added
- Sequences: `GET /api/v1/sequences/{id}/enrollments` lists enrollments with `status`, `current_step`, `last_skip_reason` and timestamps (cursor pagination, `skipped=true` filter). The sequences page shows how many steps were skipped and the most common reasons.
- Conversations: `GET /api/v1/conversations/{id}` and its messages return the email `subject` and Gmail `email_thread_id` for email threads (null for other platforms).

### Changed
- `POST /api/v1/channels/connect-token` answers `platform: "gmail"` with a 400 that points to the dashboard connect flow (Channels → Gmail).
- `POST /api/v1/channels/{id}/gmail-filter`: the query is trimmed, an unchanged query changes nothing, and an empty query returns `gmail_query: null`.

### Fixed
- Gmail: a mail that starts matching the ingest filter later (for example a label added after newer mail was ingested) is ingested once, within a 3-day lookback. Mail already in the mailbox when a channel is connected, when its filter changes, or on the first poll after this upgrade is marked as seen and never imported, so no old mail is replied to.
- Gmail: a mail that fails to download no longer causes other mail of the same batch to be queued again or an older mail to be skipped.
- Gmail: changing the filter first collects mail that arrived under the old filter. If Gmail does not answer, the filter is not changed and the operator sees "Gmail did not answer; the filter was not changed. Try again." A paused mailbox does not pull in mail when its filter changes.
- Gmail: mail keeps its own date in the inbox instead of the time it was ingested.

## [0.27.12] - 2026-12-21

### Added
- Compose: a comment auto-reply can answer with a DM, a public reply under the comment, or both, with a field for the public reply text. The form says what is missing instead of saving the post without an auto-reply.
- Sequences: the editor warns when a step on Facebook or Instagram would go out 24 hours or more after the triggering message, outside Meta's messaging window.

### Fixed
- Comments: every Meta comment webhook event ends in a final status. A comment with only an image, GIF or sticker is logged and shown in the inbox as `[image]` and never runs keyword rules; a comment on a channel that is not connected is marked ignored.
- Posts: deleting a post (`DELETE /api/v1/posts/{id}`) also deletes the comment auto-reply rule it created, so it no longer answers comments. While that rule has approvals waiting, the delete is refused with 409, like deleting the rule itself.
- Sequences: a Facebook or Instagram step outside Meta's 24 hour window (or for a contact who never sent a DM) is skipped instead of being sent, and the enrollment moves on. The reason is stored on the enrollment (`last_skip_reason`; schema delta applied automatically on startup).
- README: the Backups section covers the media bucket, and S3-compatible storage (B2, R2, MinIO) is listed for posts with photos or videos.
- Webhook log: the `recorded` status description also covers image-only and sender-less comments.

## [0.27.11] - 2026-11-30

### Security
- Media: `POST /api/v1/media` with `sha256` links a stored file without downloading only when this workspace already has that file in its library. Any other hash is downloaded from `url` like a plain URL, so a workspace can no longer add another workspace's file by its hash, learn whether it exists, or keep it public after its owner deleted it. The ReelStack webhook still links reels by hash.

### Fixed
- Compose: a draft without media, including a LinkedIn article draft without its URL, can be saved; the Media URL and Article URL fields are required only when publishing or scheduling.
- Content: the post card of an article has an Article URL field, so a draft saved without it can be completed in the panel. Publishing it without the URL says "Add the article URL before publishing" (bulk publishing names this reason next to the skipped count). The REST API is unchanged.
- Sessions ended by a newer release (a password reset in PostStack Cloud increments `users.session_generation`) stay ended when that database runs this version.
- Telegram: removing a channel removes the bot's webhook when it points at this instance, so Telegram stops sending its messages here. A webhook pointing elsewhere (the bot was moved to another instance) is left untouched, with its pending messages. A Telegram error is logged and does not block the removal.
- Validation messages name the field in plain words ("Name must be at most 100 characters" instead of "Too big: expected string to have <=100 characters"), several messages show as separate sentences without doubled periods, and rule form messages say what to enter.
- Brands: the New brand form reports field errors before the plan limit, and the limit message links to the plans.
- API keys: a request refused because PRO is missing (402) no longer updates "last used", so a paused key does not show "Used now".
- `docker-compose.prod.yml`: the host port is set with `HTTP_PORT` (default 80). A `PORT` in `.env` still sets the host port as before, but no longer moves the app off port 3000 inside the stack, which used to leave web unhealthy.
- Webhooks: an endpoint or alert URL with a malformed host name (an empty label like `a..b`, a label over 63 characters, a leading or trailing hyphen) is rejected when saving instead of failing every delivery.
- Outbound webhooks: events right after a license is restored are delivered. The worker re-checks the stored license when its cached answer is "not entitled", instead of dropping events for up to a minute.
- Publishing: a post on a channel that needs reconnecting, is paused or disconnected is held with the reason shown in the queue and API (`last_error`), and sends `post.held` and the problem alert, like a post whose token fails during publishing.
- Media: the ReelStack webhook accepts only a SHA-256 hex digest as `outputSha256`.

## [0.27.10] - 2026-11-29

### Fixed
- Outbound webhook URLs, alert webhook URLs and Telegram channel secrets stored in the versioned format by a newer release are read correctly, so moving back to this version keeps webhooks and Telegram working.
- Media: deleting the id returned by a URL upload removes the file from the library and storage (when nothing else uses it), with the same protection for posts that still need it.
- Rules: a double click on Save creates one rule. The form locks while saving, and `POST /api/v1/rules` accepts `Idempotency-Key`.
- Compose: a draft can be saved with only a brand and a title. Publishing and scheduling list what is still missing next to the button.
- Gmail uses the Google client saved in Settings (same as YouTube); without one, the Gmail tile explains that Gmail is not configured instead of opening Google's error page.
- Bundled nginx (`docker-compose.prod.yml`) keeps reaching the app after `docker compose restart web worker`, instead of answering 502 until nginx is restarted.
- Sequences: enrolling into a draft or archived sequence answers 409 "Sequence is not active"; activating a sequence needs PRO, like creating one.
- Contacts import: errors name the field (e.g. `channel_id`), and a request that imports nothing answers 422.
- Webhooks: outbound and alert webhook addresses on loopback (including `localhost`), private or CGNAT networks are rejected when saving unless `WEBHOOK_ALLOW_PRIVATE_TARGETS` is on, matching delivery. An endpoint saved earlier with such an address (which was never delivered to) can still be turned on or off, but editing it requires a different address or `WEBHOOK_ALLOW_PRIVATE_TARGETS`.
- Content and posts: an unknown brand (`profile`) or post platform is rejected with 422 (platform letter case does not matter and `twitter` is accepted as `x`, so existing posts stay editable); a brand used by unpublished content cannot be deleted (409 names the content).

### Changed
- API keys on an instance without PRO are paused, not expired: requests answer 402 `pro_required` with the plan link, and the same keys work again once PRO is active. Settings shows them as "Paused — requires PRO". Keys expired by the previous nightly enforcement stay expired.
- Workspace name can be changed in Settings > Account and with `PATCH /api/v1/workspace` (`name` and `message_retention_days` are independent).

## [0.27.9] - 2026-11-28

### Fixed
- Registration: mistakes in the form no longer use up the registration limit (5 attempts per hour per IP), and validation errors name the field to correct, e.g. "Password must be at least 8 characters". A separate, looser limit (60 requests per hour per IP) protects the endpoint from flooding.
- Inbox: on the first visit from a browser in a different time zone, only the conversation list is refreshed. An open thread is no longer reloaded under you (which cleared a half-written reply), and the reply box stays usable during the refresh.

### Changed
- Releases are blocked while any pull request, issue or Dependabot / code scanning alert is open (`release-gate.yml`, `scripts/release/open-items-gate.sh`); secret scanning alerts and draft security advisories are checked at the start of each release cycle. Only non-critical items may wait, with label `deferred-next-release`, for up to 30 days.
- Dependency updates (maintenance group).

## [0.27.8] - 2026-11-26

### Fixed
- Uploaded images are decoded once to reject truncated or corrupted files (for animated GIF/WebP, the first frame is checked). Decoding runs one image at a time per process and is limited by estimated memory (`MEDIA_DECODE_MAX_BYTES`, default 512 MiB), so very large images are rejected with a clear message instead of exhausting server memory; typical phone photos, including 108 MP, are accepted.
- Link preview pictures are uploaded outside the database transaction, so slow storage no longer holds database connections; protection against concurrent media deletion is kept.
- Invalid brand fields return 422, matching the API documentation.
- Service secrets (Telegram, TikTok, AI provider and integration keys) are no longer offered to password managers.
- Messages from requests inside a dialog appear in a live region in that dialog, and page messages wait until the dialog closes.

## [0.27.7] - 2026-11-25

### Fixed
- Uploaded and imported images must be readable images; a file with only an image signature is rejected.
- API keys with an expiry date in the past are rejected with a field error, and expired keys are labelled in Settings.
- Publishing an already scheduled post again returns a clear "already scheduled" conflict, and scheduling or rescheduling is limited to 10 years ahead.
- The FREE brand limit is enforced for the REST API as well as the dashboard. Brand and tag names are trimmed and validated, and an unknown AI disclosure value returns a validation error instead of a server error.
- Outbound webhooks: the API shows when the previous signing secret expires during rotation, transport headers such as `Expect` are ignored, duplicate header names are merged case-insensitively, and the endpoint edit form shows validation errors next to the field.
- Deleting media that is still needed names the post and date instead of an internal ID, and link previews are protected against concurrent media deletion.
- Dashboard: the Queue refreshes a stale card after a conflict, the reschedule form explains which dates are allowed, Escape returns focus after a confirmation dialog, errors show inside an open dialog, and 403/404 pages keep the dashboard layout.
- The Telegram bot token is masked and cleared after submitting, and connecting YouTube without a configured client returns to Channels with instructions.
- Contacts and Activity show a loading state while details load.
- Callback URLs in Settings → Integrations wrap on small screens (#123), and X, Telegram and Gmail channels show their icons (#124).

### Changed
- `/privacy` and `/data-deletion` explain that backup copies of deleted media files are kept for a period set by the operator; `docs/DEPLOY.md` recommends a 30-day lifecycle rule for versioned media buckets.

## [0.27.6] - 2026-11-25

### Security
- Release and deployment workflows validate release tags before use, deploy the exact image digests built for the release, keep deployment output in private server logs, and use separate restricted deploy keys for TEST and PROD.
- CI tooling downloads (ffmpeg, npm) are pinned and checksum-verified, and workflows run with read-only tokens by default.

### Added
- Release image manifests are attached to each GitHub release so a deployment can be rolled back to an earlier release; `docs/DEPLOY.md` describes the manual rollback by image digest.

## [0.27.5] - 2026-11-24

### Added
- Delete media from the Compose library or via the API. Media needed for pending publications is protected. For platforms that fetch media by URL, protection lasts for one hour after publication. Shared storage objects are kept while referenced.

### Fixed
- Show failed approved replies in Inbox, Approvals, and Overview, and let operators retry failed deliveries from Approvals.
- Apply the 2,000-character reply limit when editing an approval.
- Compose requires a future date for scheduled posts and validates the title, brand, platform, content type, and media addresses before saving.
- Inbox keeps the latest filter and shows a clear state for unavailable conversations. Rules keeps the latest editor and accepts public-comment replies without DM text.
- Invalid rule and approval IDs return 404. The publishing API validates schedule timestamps and media addresses, and manual replies validate message text before queueing.
- Outbound webhook deliveries use the previous signing secret for up to 24 hours after rotation.
- Webhook endpoints reject transport-managed custom headers and store each selected event type once.
- The add-endpoint form keeps its values on validation errors, and actions on removed endpoints refresh the list with a clear message.
- OpenAPI lists HTTP 402 responses for PRO-gated operations that were missing them.
- Rotations made before this release stop using the previous secret immediately; only rotations made from now on keep the previous secret signing for 24 hours.

### Changed

- REST publish and reschedule accept `when` only as `now` or an ISO 8601 timestamp with `Z` or a UTC offset (for example `2026-12-01T09:00:00+01:00`); timestamps without a zone are rejected.
- Clarified that deleting content leaves linked posts and scheduled deliveries in place.

## [0.27.4] - 2026-11-23

### Security
- Enforce the instance origin for browser API writes authenticated by a dashboard session.
- Dashboard form submissions from sibling subdomains are refused; only same-origin requests may change data.
- Sign-in and registration accept only same-origin submissions.

### Fixed
- Channel updates with no editable fields return a validation error.

## [0.27.3] - 2026-11-22

### Fixed
- Disable brand save buttons while requests are pending and keep API key form values and permissions after validation errors.
- Align all eight platform columns, including Telegram, in the desktop Brands table.
- Keep sign-out and realtime connections aligned with current dashboard sessions, including Basic-auth proxies.
- Restore dashboard visibility when returning through browser history.

### Changed
- Signing out resets the public website's saved theme along with this site's browser storage.

## [0.27.2] - 2026-11-22

### Security
- Standardize dashboard session handling, browser history lifecycle and one-time signing value display.
- Dashboard pages ignore non-Bearer `Authorization` headers, so instances behind a Basic-auth proxy keep working.
- Signing out also clears this site's browser cache and storage.

### Fixed
- An unknown platform filter on the webhook diagnostics page no longer returns a server error.

## [0.27.1] - 2026-11-19

### Fixed
- Show the scheduled TikTok publishing notices in Compose in English, matching the rest of the interface.

## [0.27.0] - 2026-11-18

### Changed
- Use the PostStack favicon mark consistently across the public website, dashboard, authentication pages and social cards; include a 1024px application icon while preserving custom instance branding.

## [0.26.0] - 2026-11-17

### Fixed
- Keep key public navigation links visible on phones, provide the full-size composer preview, and remove repeated illustration text.

### Changed
- Redesigned the instance public website with TSA typography and themes, illustrated publishing workflows, clearer navigation and responsive service documents. Instance branding continues to supply its own identity and accent.

## [0.25.0] - 2026-11-17

- Meta: Graph API v27.0 for Facebook and Instagram (strict live probe passed for every surface except the Instagram DM send, verified manually on TEST: DM reply sent through v27).

### Fixed
- Keep Gmail email cards fully readable in shorter inbox thread panels.
- Build landing assets during `verify:local` so clean checkouts include public assets.
- Use optional `OPERATOR_EMAIL` for the standard instance contact page; when unset, direct visitors to their instance administrator. White-label contact settings remain unchanged.
- Show the inherited TikTok caption only when the caption field is empty, with a clear label.

## [0.24.0] - 2026-11-16

- Public website: distinct page content, a TikTok composer preview, configured TikTok data and publishing terms, and instance addresses derived from APP_URL. Platform permissions are shown only for TikTok.

- Public instance website: nine connected pages with runtime branding, configured integrations and permissions, publishing guidance, contact details, privacy, terms and data deletion instructions. Signed-in visitors still open the dashboard from `/`.

## [0.23.0] - 2026-11-16

- MCP: publish tool documents TikTok Direct Post consent and requires explicit creator confirmation before agents set it.
- API: channel post listing returns a clear unsupported-platform error for channels outside Facebook and Instagram.

- TikTok: optional advanced token connection with per-channel issuing app credentials, encrypted storage and automatic token rotation. OAuth through the instance app remains the default; available in Channels and `POST /api/v1/channels/connect-token`.

- TikTok: clearer publishing errors with provider codes, explicit Direct Post API consent with an audit record, and photo titles (90 UTF-16 units) alongside descriptions (4000).

## [0.22.0] - 2026-11-16

### Added
- Sign in to `/mcp` with OAuth: add `https://your-domain.com/mcp` as a custom connector in Claude.ai or ChatGPT (or Claude Code), sign in to PostStack and approve the consent screen, choosing the workspace and Read only or Read and write. No key to copy. Tokens act like an API key of that workspace with the approved permissions (1-hour access token, rotating refresh token). Connected apps are listed under Settings → API keys with their last use, and Disconnect ends access at once. Discovery follows the MCP authorization spec (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`); clients register dynamically or with a Client ID Metadata Document. Requires API access (PRO). Clients must use public-client authentication (`none`) and supported scopes when sending `scope`; omit `scope` to use the consent preset. Authorization requests have size and rate limits, and may return 429. OAuth connections require current workspace membership; using a previously rotated refresh token ends the connection, requiring sign-in again.

## [0.21.0] - 2026-11-15

### Added
- Built-in MCP server at `POST /mcp` (stateless Streamable HTTP) for AI agents such as Claude Code and Cursor. Tools are generated on the fly from this version's OpenAPI document (one per operation, named by `operationId`, with read-only/destructive hints) and each call goes through `/api/v1` with the caller's API key, so permissions, workspace isolation and rate limits are the API's. Only operations the key's permissions allow are listed. `/mcp?mode=compact` offers two tools instead (`search_operations`, `call_operation`). See [README](README.md#mcp-server-ai-agents).
- OpenAPI: every operation has an `operationId`; content, post and brand create/update operations now document their JSON request body (generated from the same validators the API uses), and the brand/content/post item paths declare their path parameters.

### Fixed
- OpenAPI: `POST /api/v1/webhooks` no longer lists binary upload media types; it accepts JSON only.

## [0.20.0] - 2026-11-11

### Added
- LinkedIn Company Pages: the new **LinkedIn Company Page** tile signs in with the organization permissions and lets you pick your profile and/or the Pages where you are a Super admin or Content admin; each becomes its own channel publishing text, image, video and article posts as the Page. The regular LinkedIn profile connection is unchanged and works without the Community Management API product. Channels expose `metadata.subKind: "organization"` in `GET /api/v1/channels`. See [DEPLOY](docs/DEPLOY.md#linkedin-company-pages).
- TikTok photo posts: 1–35 images (WebP/JPEG, ≤ 20 MB each) through TikTok's Photo Post API, in the composer and API, as Direct Post (creator privacy, comments and commercial disclosure with confirmation) or to the TikTok inbox. Photos are pulled from `TIKTOK_PULL_URL_PREFIX`; a URL outside the verified prefix is rejected before sending. Progress is tracked until TikTok reports the final state and the public post id when available. See [DEPLOY](docs/DEPLOY.md#tiktok-media-url-prefix-photo-posts).
- Threads: mixed carousels with 2–20 images/videos, available in the composer and API. Container readiness and publication progress survive worker restarts; an uncertain publish is checked without another publish attempt.
- Telegram publishing: a connected bot can publish scheduled text, photo, video and 2–10 item albums to a channel or group. Set **Publish to** (`@username` or chat id) in the channel settings or with `PATCH /api/v1/channels/{id}` (`publish_target`); PostStack checks that the bot is an administrator with permission to post before saving. Captions follow Telegram limits (4096 text, 1024 media), media is fetched by Telegram from its URL (photo ≤ 5 MB, video ≤ 20 MB), rate limits honor `retry_after`, and a post links to its `t.me` message for public channels. See [Telegram connections](docs/TELEGRAM_CONNECTIONS.md#publishing-to-a-channel).
- Stories: an Instagram Story video over 60 s (Story format or auto-Story in `media` mode) is split into consecutive 60 s clips and published as separate Stories in order; a retry never repeats a published clip. The composer shows the number of Stories before publishing, `POST /api/v1/posts/{postId}/publish` returns `storySegments`, and the post in Queue shows the split and the auto-Story card-fallback reason. See [Stories](docs/STORIES.md#video-length).

### Changed
- `POST /api/v1/posts/{postId}/publish` returns `storySegmentsPending: true` while a Story video from a URL is still being ingested; `GET /api/v1/posts/{postId}` then reports `delivery.storySegments` (Instagram) once its length is known.
- TikTok photo captions allow 4000 characters in the composer (video stays 2200), the carousel label shows the real media limit of the selected channels (TikTok photos 35), and the two TikTok media-URL errors are distinct: outside `TIKTOK_PULL_URL_PREFIX` vs TikTok's `url_ownership_unverified` (verify the prefix in the TikTok portal for the app mode in use).
- Channel connection: an OAuth session that timed out (state cookie gone after 10 min, e.g. a slow provider login) now shows "The connection session expired — please try again" instead of the generic invalid-state message.
- Auto-Story `media` mode accepts Facebook Story video up to 120 s (was 90 s), as measured on a live Page.

### Fixed
- Threads: a newly connected channel's ~1 h token is exchanged for a 60-day token (refreshed before expiry), so publishing no longer fails an hour after connecting. A container request that Threads rejects now shows the real error (expired token marks the channel *Needs reauth*) and can be retried after reconnecting; only a timeout or network failure still asks for a manual check. Channel health checks and the hourly sweep detect an expired Threads token.
- Publishing distinguishes provider permission, quota and X credit errors from expired tokens, and respects Retry-After and X rate-limit reset headers while preserving uncertain-publication recovery.

## [0.19.1] - 2026-11-10

### Added
- Docs: [Stories](docs/STORIES.md) explains why Facebook can add a shortened preview of every new reel to the Page's Story (a Page setting in Meta Business Suite that the API cannot read or change) and how to turn it off. The Auto-Story panel of a Facebook channel links to that Page's reel composer and to the guide.

### Changed
- Story cards: the button text follows the post language (post, then its content, then English), e.g. "Zobacz całą rolkę" for Polish posts. The composer has a language select for posts.

## [0.19.0] - 2026-11-10

### Fixed
- Story cards rendered boxes instead of text on Docker installs: the web and worker images now include fonts with full Latin (incl. Polish) coverage, and the image build fails if no such font is available.

### Added
- Auto-Story mode (PRO): choose what the automatic Story after a post contains — `card` (the generated card; for a video post it now uses a frame from the video as its picture) or `media` (the post's own photo or video re-published as a Story; for a carousel the first item). Set the default per channel and override it per post in the composer or via the API (`autoStoryMode`, channel `default_auto_story_mode`). Media that exceeds Story limits (for example video longer than 60 s on Instagram or 90 s on Facebook) falls back to the card and the reason is recorded. Existing channels keep the card.

## [0.18.3] - 2026-11-10

### Fixed
- Stories: posts with the Story format on Facebook (photo and video) and Instagram (both login types) are now published as Stories. Previously Facebook sent them as regular videos and Instagram rejected them. The automatic Story after a feed post is unchanged.
- LinkedIn: the Article format now publishes a link post with title, optional description and an optional thumbnail (Posts and Images API). Posts and the API accept an `articleUrl`; a previously scheduled article without one fails with a clear reason.
- Scheduling: a post could stay "scheduled" without being published when the app server clock was slightly ahead of the database clock. Due-time checks now use one consistent clock.

## [0.18.2] - 2026-11-09

### Added
- Insights: the Reach summary card now shows the total for the selected 7 or 30 days. The value is Instagram's own unique-accounts count for the whole period (not a sum of daily values, which would count repeat viewers more than once), collected by the existing worker within the same rate limits.

- Settings → Integrations: OAuth client credentials for YouTube, TikTok, LinkedIn, X and Threads can now be entered in the dashboard (or via `GET`/`PUT /api/v1/settings/publishing-oauth`, operator scopes `instance_config:read`/`instance_config:write`) instead of only in `.env`. Secrets are stored encrypted and never returned; a dashboard value takes precedence over the environment variable, and clearing it falls back to `.env`. Changes apply without a restart.

### Fixed
- Channels: platform counters and the platform filter show "X" instead of the internal name "twitter".
- X: reading or deleting a post that no longer exists on X (`GET`/`DELETE /api/v1/posts/{postId}/platform`) now reports it as gone instead of failing with 502. X answers such requests with HTTP 200 and a "resource not found" problem rather than 404.

## [0.18.1] - 2026-11-09

### Changed
- Removing a channel (dashboard or `DELETE /api/v1/channels/{channelId}`) now disconnects it everywhere: stored credentials are cleared, Insights collection stops and background syncs no longer bring it back. Its history is kept; the API no longer hard-deletes the channel or returns 409 for channels with sequence enrollments. Reconnecting the account restores it.

## [0.18.0] - 2026-11-09

### Added
- Insights (PRO): opt-in account statistics for Instagram channels, starting with daily Reach. One Insights screen per channel with 7/30-day ranges, an accessible chart and data table, clear access/collection statuses and a refresh button. Data is collected by the existing worker within shared rate limits and stored locally (400 days). REST API: `/api/v1/channels/{channelId}/insights` (status, account report, collection on/off, refresh). See `docs/INSIGHTS.md`.

### Fixed
- Inbox "Older" no longer repeats the first page when the database session uses a non-UTC time zone.

## [0.17.8] - 2026-11-08

### Fixed
- Inbox restores every loaded page after a refresh of an "Older" view, and browser Back closes a thread opened after a refresh.

### Added
- API: read and delete a published X post from its PostStack post (`/api/v1/posts/{postId}/platform`).

## [0.17.7] - 2026-11-07

### Fixed
- AI provider dialogs restore focus to their opening button when closed. Overlong API keys show the 500-character limit beside the field while preserving the form.

### Added
- AI providers can be connected, tested and reordered in Settings, with automatic replacement, Main and Answering now indicators, and a shared JSON/API list. Existing AI settings migrate automatically.
- Compose Instagram and Facebook carousels with 2–10 media items from URLs, uploads or the media library. Reorder and remove slides, preview thumbnails, and check channel support before scheduling. The media API also lists ready files and accepts binary uploads.

## [0.17.6] - 2026-11-06

### Fixed
- Invalid brand colours show an inline error while keeping the editor open and preserving entered values.
- Draft edits containing NUL show a validation message without replacing the Inbox thread or changing the saved draft.
- Long approval replies wrap inside their cards on mobile and desktop.
- Contact email addresses remain readable after htmx navigation behind Cloudflare.

### Added
- Facebook video carousels are available when channel ads permissions are confirmed. Channels show availability and explain missing access; Facebook OAuth can optionally request `pages_manage_ads` with `META_REQUEST_ADS_SCOPE=true`.

## [0.17.5] - 2026-11-05

### Fixed
- Login and registration now start CAPTCHA verification on load, wait inline when submitted early, and submit automatically once verified without a popup. Verification failures allow an inline retry.
- Queue details and Content cards show how many media a scheduled post has.
- The landing page headline keeps the space between its words.

### Added
- Stored secrets can be read in the upcoming `ps2` format bound to their workspace and record, so a later version can migrate secrets without blocking a rollback. New optional `ENCRYPTION_KEY_PREVIOUS` and `ENCRYPTION_READ_MODE` settings (see docs/DEPLOY.md); writing is unchanged.
- Instagram carousels publish 2–10 images or videos in order, including accounts connected through Instagram Login, with AI disclosure on the parent post.
- Facebook Page carousels publish 2–10 photos as one post; video items are rejected by destination-specific media validation. Editorial `mediaUrls` publishes the full list and preserves it when editing pending posts.

### Changed
- Login and registration captcha use ALTCHA library 2 and widget 3.

## [0.17.4] - 2026-11-05

### Fixed
- Inbox replies in comment threads are public replies to the latest comment; unsupported reply types are explained before sending, and Needs reply stays until delivery succeeds.
- New YouTube comments keep their video links, Inbox preview and originating comment in Approvals.
- Validation preserves Compose drafts, explains reply and rule errors, and improves approval editor labels and keyboard focus.
- Unavailable detail panels and webhook history use consistent response statuses; long rule values keep actions reachable and mobile New post keeps its plus visible.
- Closing list details restores focus to its row after the close response settles.
- Post cards link to X posts and TikTok public videos; TikTok uploads without a public video link offer a clearly labelled channel profile link.
- Compose guides unassigned channels through brand setup in one click, opens the relevant channel assignments on mobile and links back to Compose.
- Dashboard dates, message clocks and timestamp tooltips use the browser's time zone; Overview and Activity count today's replies in that same calendar day.
- Inbox threads keep their address on refresh; browser Back closes the thread and Forward restores it. The command palette also works after restoring history.
- Channel connection shows one advanced token entry point.
- On mobile, going Back from an Inbox thread returns keyboard focus to its row.

## [0.17.3] - 2026-11-04

### Changed
- Channels: one "+ Connect channel" button at the top opens a side panel with a tile per platform (what each one does, PRO lock, two Instagram options, Telegram token in the tile); `/channels?connect=1` and ⌘K "Connect channel" open it directly; with no channels the tiles show on the page; Managed connections are folded below the list.

### Fixed
- Facebook videos are stored as `<page>_<post>` (was the video id), so comment auto-replies on videos published with PostStack match their rules again.
- YouTube: a first comment on a private video is skipped with reason `private_post` instead of failing with 403 and an alert.
- Post card links for older Facebook Reels stored with a bare id open the post; an unpublished Facebook post has no link.
- Opening an Inbox thread, a Queue post or a Contact while an earlier open is still loading no longer lets the slow answer replace your latest choice (htmx `hx-sync` replace).
- `/channels?platform=<unknown>` shows the default list (was HTTP 500).
- New rule, New sequence, Edit rule and Telegram connect show the field message ("Name is required.", "That doesn't look like a Telegram bot token") next to the form; the extra "server error" toast on a 422 is gone.
- API key names must be non-blank (max 100); brand key ≤ 64 and name ≤ 100; rule tone/custom prompt and the default AI prompts over their limit return 422 instead of being cut silently.
- Compose accepts only http(s) media URLs and names an over-long field (422) instead of "Could not read the form".
- Esc in ⌘K returns focus to the "Jump to…" button.
- AI provider: an account with no credits left (OpenAI `insufficient_quota`) is reported as `no_credits` with a billing hint, instead of a rate limit to retry.
- Problem alerts: a malformed custom header returns 422 with the reason next to the field (was HTTP 500).
- Text fields with a NUL character are rejected with 422 instead of HTTP 500.
- A failed AI draft (e.g. provider rate limit) shows its reason in the Inbox instead of "generating" forever; Settings → AI counts generations and failures over the same week.
- Any htmx save that fails (no connection, server error) shows a visible error instead of looking saved.
- Side menu scrolls on short windows, so Settings stays reachable.
- Add brand, Edit rule and the alert fallback keep the form open with your data and show the reason next to the field (htmx now swaps 422 responses).
- The post card shows when the post was published (`deliveries.sent_at`), not the last row update; Facebook post links use the `page/posts/id` or `watch/?v=` form.
- Settings tabs on a phone no longer draw a stray divider; Inbox comments link to "view post" instead of a raw video id.

### Added
- Overview "Sent today" / "Sent (all time)" open Activity → Sent replies with the same rows the cards count.

## [0.17.2] - 2026-11-04

### Fixed
- Facebook Reels: the post is stored as `<page>_<post>`. Facebook returns a bare post id for Reels, which Graph rejects (error #12 "singular statuses API is deprecated"), so the first comment under a Reel failed.

### Changed
- Dependencies: jose 6.2.14, hono 4.13.14, pg 8.23.1, @playwright/test 1.64.1, Node 22.23.4 (Docker), docker/login-action 4.7.0.
- Releases: every final version tag now gets a GitHub Release with notes from this changelog.

## [0.17.1] - 2026-11-04

### Added
- Webhooks (PRO): new `message.received` and `comment.received` events for messages and comments from contacts. The payload carries identifiers only (channel, platform, conversation, message/comment, contact), never the text; read the content with the new `GET /api/v1/messages/{id}` and `GET /api/v1/comments/{id}` (scope `conversations:read`). Our own replies never emit them. Endpoints subscribed to all events receive the new types too.
- Activity: inbound message and comment rows show who wrote and a snippet of the text; the panel links to the conversation and the video/post.

### Fixed
- Settings: on a phone the tabs wrap to a second row instead of scrolling sideways, so every tab is visible.
- Post links in the Inbox comment list and the Activity panel are used only when they are http(s).

## [0.17.0] - 2026-11-03

### Added
- AI provider setup: Settings → Integrations → AI provider now has a provider picker (OpenAI, Anthropic/Claude, OpenRouter, Groq, custom), an automatic Base URL, a model list fetched from the provider with your key (cached 24 h, with Refresh; type any other model name), and a connection test that runs before saving. Claude is called natively (`/v1/messages`). API for agents: `GET/PUT/DELETE /api/v1/settings/ai`, `POST /api/v1/settings/ai/models`, `POST /api/v1/settings/ai/test`, behind the new operator-only permissions `instance_ai:read` / `instance_ai:write` (never implied by a full-access key; only the instance operator can grant them, and a key stops working if its creator stops being the operator). The response never contains the API key. New `AI_PROVIDER` setting (older installs infer it from `AI_BASE_URL`).

### Changed
- **Upgrade note:** calls to the AI provider (drafts, rephrasing, model list, test) now go through the SSRF guard. A custom Base URL on a loopback, private or CGNAT address (Ollama, LM Studio) is blocked until it is listed in the new `AI_ALLOWED_PRIVATE_TARGETS` (hosts, IPs, IPv4 CIDRs, optional port; see docs/DEPLOY.md). Cloud-metadata / link-local addresses are always blocked.

### Fixed
- AI with Claude: `temperature` is no longer sent to Anthropic (Claude 5 answers it with HTTP 400). An existing `AI_BASE_URL=https://api.anthropic.com/v1` now uses the native Anthropic API.
- AI settings: the saved API key is never sent to a different provider or host. Changing the provider or the Base URL host requires the key in the same request (`422 API_KEY_REQUIRED`); the generic credentials endpoint no longer edits AI settings.
- Post preview card: a post PostStack published now links to the platform (YouTube, Facebook, TikTok) even when only the platform id was stored.

## [0.16.2] - 2026-11-03

### Added
- Dashboard: a published post now shows as one preview card (picture, text, channel, date, link to the platform) in the Engagement post panel, the Queue panel of a published post, Content and the details of `post.published` / `post.failed` in Activity. Posts published with PostStack come from our own records; a post made outside PostStack (e.g. by hand on Facebook) is read once from the platform, its picture copied into our storage, and remembered in the new `post_previews` table (folded into migration 0006, reconcile delta `0021`). If the platform cannot be read, the card shows without a picture instead of an error.
- API: `GET /api/v1/conversations/{id}/messages` returns `failure_reason` on every message. For an outbound message that ended `failed` (a reply the platform refused for good or that failed on every retry) it carries the reason (secrets redacted); otherwise `null`. New column `messages.failure_reason` (folded into migration 0006, reconcile delta `0020`).

## [0.16.1] - 2026-11-03

### Changed
- Facebook/Instagram DMs: a manual reply after Meta's 24h window is no longer attempted. The API answers `422 messaging_window_closed` with the reason, and the Inbox disables the reply box and Send with an explanation instead of "sending as a human-agent message" (which Meta rejects unless it approved the Human Agent permission). Operators with that approval set `META_HUMAN_AGENT_APPROVED=true` to keep sending with the tag up to 7 days. Comments and automations are unchanged.

## [0.16.0] - 2026-11-03

### Fixed
- Inbox: a manual reply the platform refuses for good (e.g. Instagram "Human Agent" not approved) shows in the thread as not delivered, with the reason. Overview's "Needs attention" counts every post that needs a fix, not just the ones listed, and the Queue row menu is no longer clipped on a short list.
- Inbox: a thread opens on its newest message (also on a phone) and the 5 s refresh keeps it there unless you scrolled up; search treats `%` and `_` literally; a manual reply Meta refuses for good (window closed, Human Agent tag not approved) is no longer retried three times into the dead-letter queue and shows in the thread as "Not delivered".

### Changed
- Inbox and Compose (UXFLOW1 stage 10): the reply box and the Compose form use the full width (a global `form{max-width:460px}` was capping them), Media URL gets its own row, the Inbox search takes a full row with date and channel filters under "Filters", the conversation list gets an "Older" button (keyset cursor), "Create & open" has one arrow, and the reschedule toast and label in Content are in English.
- Settings (UXFLOW1 stage 7): each tab is its own address under the top tabs (`/settings/account`, `/api-keys`, `/ai`, `/data`, and for the instance operator `/integrations` and `/license`); old `/settings#tab` links land on the right page. API keys: the key list comes first and a key is created in a side panel by picking Read only, Publishing, Inbox & automation or Custom, with a compact Read/Write table only for Custom. Integrations: a list of services with their state and one page per service: addresses to paste at the provider, the keys to enter, saved together in one request (blank fields are kept), and the environment variables for providers configured on the server. Automation is now AI (default prompts and a pointer to the AI log). Managed connections (Sources) moved to the Channels page.
- Queue page (UXFLOW1 stage 6): Scheduled, Published and Canceled sections, each with its own count and "Show 20 more", so a long schedule no longer hides published posts. Scheduled posts are grouped by day in your time zone with day shortcuts; failed, held and unknown posts sit in a band above the list with a Review list. Rows show the post text; clicking one opens a panel to edit the text, reschedule, publish now or cancel without leaving the list. Each section has a full list with Earlier/Later or Newer/Older pages. The reschedule form is in English.
- Brands page (UXFLOW1 stage 9): one table, brands as rows and platforms as columns, each cell a channel picker that saves as before; name, colour, icon, Story template and AI disclosure moved to an Edit panel (Delete at its bottom), "Add brand" opens a panel, a search box and a note about slots with several matching channels. On a phone each brand is a collapsible card with the same pickers.
- Contacts page (UXFLOW1 stage 4): same list as Events — search, Subscribed/Unsubscribed counters, brand, channel, platform and tag filters, a total with Newer/Older pages over every contact (contacts never seen sort last and are reachable), and a details panel with email, phone, channels, tags and a link to the conversations. The old "Load more" (limit 1000) and the `/contacts/list` fragment are gone.
- Activity (UXFLOW1 stage 3): one page, `/activity`, with three logs on the shared list: Events, Webhooks (what the platforms delivered and how each was handled, with status counters, filters and raw payload) and AI log (every generation with prompt and response). Pick the log with the tabs; `/events` and `/webhooks/:id` redirect there. Settings → Automation keeps a count and a link instead of the long AI list, and Webhooks keeps subscriptions, alerts and endpoint activity.
- Engagement page (UXFLOW1 stage 5): posts show their text and link back to Content when we published them; message reactions are a second view at `/engagement/messages`; both have search, brand and account filters, Newer/Older pages over everything in SQL and a details panel. Posts are now ordered by latest reaction, no longer capped at the top 200. New index on `message_reactions (workspace_id, created_at)`.
- Events page (UXFLOW1 stage 2): filters, severity counters, search, Newer/Older pages over the whole log and a details panel beside the list (full screen on a phone); the address holds the view, so links, Back and reload keep it. Built on a shared list component for the other long lists.
- UI menu (UXFLOW1 stage 1): the sidebar is grouped by job (Publishing, Conversations, Automation, Setup) with a "New post" button; the phone bar is Overview, Queue, New post, Inbox and a "More" sheet with every other page; the command palette lists "New post". Inbox (unread), Approvals (pending) and Channels (need re-auth) show live counters, loaded from `/nav/counts` with a short per-workspace cache.

## [0.15.1] - 2026-11-01

### Added
- Every outgoing webhook event carries `data.workspaceId`, including `channel.*`. The contract for webhooks, post delivery and alerts is in `docs/webhook-inbox-events.md`.

### Fixed
- UI: the alert-webhook "Edit in Settings" link opens the right tab; Queue lists scheduled posts soonest first with sent and canceled last; secondary text and status colours meet 4.5:1 contrast in both themes; sidebar icons are unique; leftover Polish strings are English.
- The marketing pages can open the measurement frame used by Google Tag Manager when it is configured.
- TikTok inbox drafts finish delivery when TikTok reports SEND_TO_USER_INBOX; Direct Post still waits for PUBLISH_COMPLETE.
- Reconnect links for TikTok, LinkedIn, X and Threads start OAuth again. Their tokens refresh before expiry; rejected credentials and missing refresh tokens now show a reason and trigger channel alerts.
- Instagram comments and live comments in every documented webhook shape reach comment automation.
- Instagram read receipts mark sent messages as seen; a deleted Instagram message no longer enters the inbox as a new message.
- A TikTok app, URL or post rejection fails the post instead of asking to reconnect a healthy channel; an expired TikTok upload URL restarts the upload.
- Provider rate limits (HTTP 429) are retried instead of failing the post at once.
- YouTube chapters: `youtubeChapters` (API and Compose) are checked against YouTube's rules (at least 3, first at 00:00, 10 seconds apart) and appended to the description at publish.
- YouTube film fields in the API and in a new Compose YouTube section: `youtubeLicense`, `youtubeEmbeddable`, `youtubePublicStatsViewable`, `youtubeNotifySubscribers`, `youtubeDefaultLanguage`, `youtubeRecordingDate` and `youtubeLocalizations`, alongside the existing visibility, category, tags, made-for-kids and AI choices. Made-for-kids has no default in Compose. Age restriction, playlists and subtitles are not available through the API and stay in YouTube Studio.

## [0.15.0] - 2026-11-01

### Changed
- URL media registration now returns 202 with a durable ingestion handle; poll `GET /api/v1/media/:id` before publishing. `?wait=true` waits up to 60 seconds, and stored checksum references still return 201. Editorial publish and Compose also queue remote media and wait in the delivery worker; response shapes and scheduled publication times are preserved.
- Since 0.14.0, brands/content/posts/media API routes require their corresponding scopes. This is a breaking change for keys with explicit scope lists: add the required permissions. Empty scope lists retain full access. Valid keys missing a required scope now receive HTTP 403 `insufficient_scope`, with the scope named in the message; missing or invalid credentials still receive 401.

### Fixed
- Videos up to 16 MB upload again on YouTube, TikTok and LinkedIn when storage answers a whole-object range with a plain 200 (Backblaze B2).
- YouTube selects Shorts only for known 9:16 videos up to 60 seconds, resolves queued media after ingestion, and validates explicit Shorts before upload.
- Concurrent media ingests finish downloading to temporary disk before uploading to slow object storage.
- Large media downloads remain active while storage uploads apply backpressure; ingestion errors identify the failed stage.
- Brand card channel counts refresh immediately after assigning or clearing a channel slot.
- Startup automatically adds the seven publishing scopes to API keys containing all 19 pre-0.14.0 scopes. Narrower, empty and null scope lists are unchanged.
### Fixed
- API documentation handles skipped document transitions when returning with Back or Forward.
- Realtime reconnects no longer log a raw browser Event as an application error; SSE responses disable proxy transformations and buffering.
### Added
- Cancel and publish-now delivery API actions and a Publish now button in Queue; content detail API includes delivery state for each post.

### Fixed
- Concurrent incoming messages update conversation activity reliably.
- Canceling a queued delivery restores its post to planned for republishing. Editing pending post text, first comment or media updates the publish payload atomically; publishing deliveries return a conflict.
- Stream URL media ingestion to S3 with a configurable 4 GiB default limit, bounded upload parts for YouTube, TikTok and LinkedIn, and saved YouTube sessions for interrupted deliveries.
- Update the pinned Bun runtime to 1.4.4 for large streamed transfers.

## [0.14.0] - 2026-10-29

### Security
- Updated `@hono/node-server` to 2.1.5 (GHSA-rmxm-3fg6-px4f). PostStack does not use the affected `serveStatic`.
- Instance credentials and license management now require an instance operator session, configurable through `INSTANCE_ADMIN_EMAILS`.

### Added
- TikTok send-time confirmation in Queue and an optional instance setting requiring confirmation for every scheduled TikTok delivery.
- Business instance branding for the dashboard, public pages, contact details and outbound notifications, with runtime landing rendering and operator settings.
- TikTok Compose controls with creator info, explicit privacy and consent, interaction restrictions, commercial disclosure, video preview and confirmed automatic scheduling.
- Saved TikTok Direct Post privacy, interaction, commercial-content and cover settings; creator-specific duration checks and automatic URL ingestion from a configured verified prefix.
- Public Terms of Service at `/terms`, shared legal-page branding and footer links, and Privacy Policy coverage of connected-account data and TikTok deletion.
- TikTok creator-info API and dashboard endpoints with channel caching, forced refresh, current posting permissions and posting-limit guidance.
- Agent skill `skills/meta-app-setup` that sets up the Meta app for an instance in the user's own browser — permissions, webhooks, redirect URIs, Instagram Business Login, Live mode — and verifies the connection.
- **Posts expose their delivery and first-comment outcome over the API.** `GET /posts` and `GET /posts/{id}` now return a `delivery` object (or `null` when the post was never sent): scheduled time, delivery status, attempts, the last error (secrets redacted), the platform post id, and `firstComment` with its own status, comment id and error. When no first comment was attempted, `firstComment.status` is `not_attempted` with a `reason` (`no_text`, `unlicensed`, `unsupported_platform`, `awaiting_publish`) — evaluated at read time, since the skip reason is not stored. Publishing with a future time now also fills the post's `scheduledDate`, which previously stayed `null`. Integrations no longer need to infer publish results from the absence of errors.

### Changed
- The `BRAND_NAME` environment variable alone no longer renames the instance; rebranding is now the Business-tier instance branding setting (Settings → Integrations → Instance branding).

### Fixed

- Show recent outgoing webhook delivery outcomes, HTTP codes, attempts and retry schedules in the dashboard and cursor-paginated API.
- Keep approval quotes and API source identifiers tied to the inbound message or comment that created each draft.
- Use the instance favicon on the API documentation page.
- Published-post webhooks now identify the workspace, channel, status and publication time; post delivery reads include the channel ID.
- First-comment results are included in publication snapshots and announced separately through `post.first_comment` after completion.
- Failed, held and unknown publication webhooks now include workspace, channel, platform, status and reason while retaining existing fields.
- Contact creation and update webhooks now carry the workspace and linked channel/platform sender identities.
- API documentation now describes every webhook event, its envelope, payload fields, signature verification and delivery retries.
- Contact erasure emits an atomic `contact.erased` event with the contact's retained channel identities for connected systems.
- Conversation status, automation and assignment changes emit `conversation.updated` with the previous and current state.
- Incoming messages and comments, including YouTube polling, emit `conversation.updated` when they reopen a closed or snoozed conversation.
- Outgoing webhook subscriptions in the API and dashboard accept `contact.erased` and `conversation.updated`.
- HTTP delivery accepts empty 204/205 responses and preserves bodyless HEAD responses.
- Overview “Sent today” counts only sent deliveries created within the current UTC day and labels that time basis.
- API documentation loads Scalar fonts without browser errors, with its font source limited to the documentation page.
- Dashboard navigation and sign-out close the realtime stream before leaving the page and reconnect live updates when returning from the browser cache.
- Instance branding displays field validation errors while preserving entered values.
- Integration setting help wraps long provider examples on narrow screens.
- White-label Privacy Policy section numbers remain consecutive when website analytics sections are omitted.
- Queue, delivery details and Content post cards show publishing times in the browser's timezone with an explicit label, and UTC when JavaScript is unavailable.
- TikTok deliveries revalidate creator choices before sending, hold changed settings with a notification, and remain processing until TikTok reports the final outcome.
- Changing a scheduled post's time now updates its delivery and publish job together. Queue and Content offer a local-time reschedule form with DST guidance; Content can move all channels together. Saved publishing settings remain unchanged.
- TikTok Direct Post requires an explicit privacy choice and respects current creator permissions; video uploads record duration with ffprobe.
- Contacts preserves search, brand, channel, and platform filters when pressing Enter or opening a filtered URL.
- Inbox history groups messages by their actual calendar day in the user’s timezone.
- Done and Reopen refresh the current Inbox list and counters automatically.
- Compose actions stay above the bottom navigation on phones, including the safe area.
- Content filters visibly retain the selected brand when that brand has been deleted.
- Dashboard fragment requests navigate to the login page when the session expires.
- Long content titles fit within the page header, with the full title available on hover.
- Instagram Business Login channel details show the messaging token expiry separately.
- Startup now automatically reconciles schema changes on existing databases across all deployment environments.
- Reconnecting a removed channel restores it to Channels while preserving its hidden setting.
- OpenAPI list endpoints document cursor pagination, actual limits, and the response location of the next cursor.
- Sign-out and sign-in handle skipped native document transitions without an unhandled page error.
- Settings identifies the credential source for each publishing connection path, including Meta and YouTube.
- Compose explains when a brand has no channels and links to Brands to assign one.
- Compose and Content warn beside the publish controls before saving a schedule whose local time shifts or repeats during a daylight saving change.
- Rule editing and duplication preserve keyword matching, priority, limits, and existing response settings.
- REST resource paths and pagination cursors consistently reject invalid identifiers.
- Content titles must contain text after trimming whitespace.
- The post description editor enforces the same length limit as the REST API.
- Incoming webhook callback URLs now wrap within the page on phones.
- Dashboard navigation and sign-out no longer start overlapping view transitions from background panel updates.
- A post can no longer be linked to content from another workspace.
- Custom webhook headers are validated before saving through the API and dashboard.
- Direct navigation to the outbound webhook panel opens the full Webhooks page.
- Mobile Inbox opens conversations in a full-screen thread with a Back button and visible reply controls.
- Both dates and channel selectors now apply Inbox filters immediately.
- Inbox shows AI draft failures with a link to the AI log, and explains when generation does not finish.
- Compose media fields now use the full available width on phones.
- Content cards and platform indicators now reflect the current delivery status after cancellation.
- Login and registration renew the security verification after an unsuccessful submission.
- The privacy page keeps the cookie table in its own horizontal scroll area on phones.
- Facebook and Instagram via Facebook Login now request `business_management` so Pages owned by a business portfolio appear when connecting; update and reconnect to grant the permission.
- Connecting a Facebook Page no longer fails for app admins with "Invalid Scopes: publish_video" on apps created with use cases.
- **Pasted-token channels now subscribe to webhooks on connect.** Connecting a channel with a pasted token (`POST /api/v1/channels/connect-token` / the Channels page paste form) previously left it without an inbound webhook subscription until someone ran the manual health check's "Fix" action — so it received no DMs or comments until that click. It now subscribes right after connecting, the same as the OAuth connection paths.

### Changed
- Meta setup docs follow the current use-case-based App Dashboard and spell out that an Instagram account needs the Instagram Tester role even when the app is Live; troubleshooting covers the "Unsupported request" token-exchange failure, "Invalid Scopes: publish_video" and the FREE one-channel limit.
- Meta channel publishing capability now reflects granted token permissions, with missing permissions shown in the API and reconnect guidance in the dashboard.
- **Facebook and Instagram (Facebook Login) connections now request publishing and comment permissions.** The Facebook OAuth flow adds `pages_manage_posts`, `pages_manage_engagement` and `publish_video`; the Instagram (Facebook Login) flow adds `instagram_content_publish`. Previously these connections could only read and message — publishing and posting the first comment silently failed with an insufficient-permissions error. A channel connected before this change keeps working for messaging but must be **reconnected once** (Channels → Reconnect) to pick up the new permissions before it can publish or comment as the Page/account.
- **Publishing API keys now use separate read/write permissions.** Editorial content requires `content:read` / `content:write`, posts and scheduling require `posts:read` / `posts:write`, brands require `brands:read` / `brands:write`, and direct media registration requires `media:write`. Full-access keys continue to work. After upgrading, reissue existing keys with an explicit permission list before their integration makes its next publishing request.
- **New API keys now require an explicit permission set.** The dashboard groups permissions by capability and adds read-only, publishing, inbox/automation, select-all and deselect-all controls. New keys cannot be created with an omitted, empty or duplicate permission list; existing keys remain unchanged.
- **Interactive channel connections now require a logged-in dashboard session.** API keys continue to authenticate `/api/v1` integrations but cannot start or complete browser OAuth flows. Dashboard connect/reconnect links and provider callback URLs are unchanged.
- **Runtime and build dependencies were updated to current supported releases.** Local Node.js tooling now requires Node 22.12 or newer, matching the production image and CI environment.
- **Release verification is stricter.** Dependency and registry-signature checks are blocking, browser tests run in CI and release verification, third-party actions and runtime base images are pinned, and worker liveness remains accurate during long-running jobs.

## [0.13.1] - 2026-08-01

### Added
- **AI-disclosure controls in the dashboard.** The brand's default AI declaration is now set on the Brands page (level + the wording that goes into the caption), and a per-channel override lives on the channel detail page for the case where one platform's output differs from the rest of the brand's. Previously these were reachable only over the API (brands) or in the database (channels), which made a legally load-bearing feature effectively unavailable in normal use. The note field appears only once a level is chosen and previews the built-in wording for that level; leaving it blank uses that wording rather than suppressing the line. **Not license-gated** — this is a compliance control, not a premium feature.

## [0.13.0] - 2026-07-31

### Added
- **AI-content disclosure per post (EU AI Act Art. 50).** A post can now declare how much AI is in it — `none`, `ai_assisted` (AI used in production, nothing that realistically depicts a real person/event/place) or `ai_generated` (realistic AI-generated or AI-altered depiction) — and PostStack turns that declaration into each platform's own disclosure flag at publish time: YouTube `status.containsSyntheticMedia`, Instagram `is_ai_generated`, TikTok `post_info.is_aigc`, X `made_with_ai`. Three levels rather than a checkbox because the platforms don't mean the same thing: YouTube's flag is scoped to realistic synthetic content and it states production assistance needs no disclosure, while Instagram's is a broad self-disclosure of AI usage — so `ai_assisted` discloses everywhere except YouTube. Facebook Pages, Threads and LinkedIn expose no disclosure field at all, which is why a post can also carry a visible in-content disclosure line placed at the start of its caption — ahead of the text, because Instagram and TikTok collapse long captions behind a "more" tap and a label has to be perceivable without interaction (with a built-in default per level; an empty note explicitly suppresses it) — on those three platforms that line is the only disclosure that reaches the audience, and it travels with the content rather than depending on a platform rendering a badge. Every publish records what actually went out — level, platform, the vendor field name, the value, why, the note text and a timestamp — on the post itself, because terminal delivery-ledger rows are pruned after 90 days and so cannot serve as evidence. A post's level is nullable: unset ("nobody said", which is what every pre-existing post holds) is kept distinct from an explicit `none` ("the operator declared there is no AI"), though both send nothing today.
- **Brand- and channel-level disclosure defaults.** A declaration resolves most-specific-first — **post → channel → brand** — because one piece of material usually goes out to every channel of a brand, so the brand is the natural place to set it once. The level and the note resolve independently, which is what makes the everyday case work: the brand holds one standard disclosure line and individual posts only say "this one is AI". An explicit `none` on a post switches a brand-wide declaration off for that post alone; an empty note deliberately suppresses the line and does not fall through to a broader layer's wording. Where each half came from is recorded alongside the publish, so the audit trail answers "why did this post disclose?" — often "because the brand says so" rather than anything on the post. Settable via `POST`/`PATCH /brands` (`default_ai_disclosure`, `default_ai_disclosure_note`; null clears). No dashboard UI yet, and channel-level defaults are currently settable only in the database.
- **YouTube publish options over the API.** `POST /posts` / `PATCH /posts/{id}` now accept `youtubePrivacy` (`private` / `unlisted` / `public`), `youtubeTags`, `youtubeCategoryId` and `youtubeMadeForKids`, and `POST /posts/{id}/publish` passes them through. Previously **every** video published through the API landed on YouTube as Private with no way to change it: the provider had always read these options, but nothing in the public API could set them. Leaving the new fields unset reproduces the old behaviour exactly, so no existing post changes visibility.
- **`GET /brands/{brandKey}/channels`** — resolves which channel a brand publishes to on each editorial platform (`{ platform, channel, ambiguous }`). An agent needs this before publishing; `GET /channels` doesn't expose `brand_key`, so callers previously could only filter by platform and guess. An unregistered brand returns 404 and an ambiguous mapping returns `channel: null` with `ambiguous: true` — resolution never guesses.

### Fixed
- **The documented API-key prefix was wrong** (`rs_live_`, the pre-rename value) in AGENTS.md, a maintenance script, and — the one that actually cost people time — the live Settings → API Keys panel, which told users to authenticate with a prefix that 401s. The panel now interpolates the real prefix from `BRAND.idPrefix`, so it cannot drift again.

## [0.12.0] - 2026-07-19

### Added
- **AI provider fallback chain (resilience + cost tiers).** The AI client can now be given an ordered list of backup providers via a new `AI_FALLBACKS` setting (JSON array of `{ apiKey, model, baseUrl? }`). `chatComplete` walks the chain — the primary (`AI_API_KEY`/`AI_BASE_URL`/`AI_MODEL`) first, then each fallback — and the first provider to return a usable completion wins. It falls through on **any** failure (non-2xx of any status, a thrown/timed-out request, or an empty/malformed completion), regardless of cause, so a reply keeps generating as long as one provider is healthy — and so you can run a free/cheap primary that automatically falls back to a paid one during an outage or once a rate-limit is exhausted. Each provider's request is built for its own model (GPT-5/o-series reasoning params respected per model), and every attempt is logged with its model + failure reason so a fallthrough is fully visible in the AI generation log. A fallback-only setup (no primary key) is valid; a malformed `AI_FALLBACKS` is ignored and never breaks the primary. Backward compatible: with no `AI_FALLBACKS` the behaviour is identical to before. Applies to both AI-drafted replies and AI rephrasing.

## [0.11.1] - 2026-07-19

### Fixed
- **AI drafting now works with OpenAI's GPT-5 and o-series models.** Those "reasoning" models renamed `max_tokens` → `max_completion_tokens` and reject any non-default `temperature`, so the shared chat client's classic `max_tokens` + `temperature` request returned HTTP 400 and produced no draft. The client now detects GPT-5/o-series models by name and sends `max_completion_tokens` with temperature omitted, while every other model (gpt-4o, and non-OpenAI providers via `AI_BASE_URL` — Groq/Ollama/OpenRouter/Claude proxy) keeps the shape it already accepts. Set `AI_MODEL` to e.g. `gpt-5.6-terra` to use it.

## [0.11.0] - 2026-07-19

### Added
- **Duplicate an auto-reply rule.** Each rule in the list has a **Duplicate** action that opens the Create form pre-filled with the source rule's settings (name suffixed " (copy)", trigger, keywords, response text, buttons, quick replies, approval flag). It POSTs as a brand-new rule on submit — the original is never touched — so a proven rule can be cloned and tweaked instead of rebuilt from scratch.

### Fixed
- **The hourly Meta health sweep no longer latches a channel to `needs_reauth` on a transient blip.** It used to only ever *trip* the breaker: a single transient `is_valid:false` from Meta's `debug_token` flagged a channel `needs_reauth` with no confirmation — and since `needs_reauth` channels were excluded from the sweep and derived Facebook/Instagram channels have no OAuth refresh path, a perfectly valid channel could never recover on its own. The sweep now reconciles in **both** directions, mirroring the on-demand health check: it still trips a healthy channel on a confirmed-bad token, and **self-heals** a `needs_reauth` channel the moment `debug_token` re-confirms the same stored token is valid. Recovery fires only on a positive re-confirmation, never on a transient/inconclusive check, so an unattended loop never flaps. `sweepChannelHealth` now also reports `recovered`.

### Changed
- **The overview "Needs attention" rows now show the platform** (brand icon + label) and the whole row is a **click-through to the channel's detail page** (`/channels/{id}`), so a broken channel is identifiable and reachable in one click. The Reconnect action is unchanged (derived channels still route to `/sources`).

## [0.10.0] - 2026-07-04

### Added
- **Direct-OAuth publishing for LinkedIn, X (Twitter) and Threads** (plus TikTok), alongside the existing Meta/YouTube flows. The Channels and Settings → Integrations pages now show **Connect** buttons and the exact **redirect/callback URIs** for every direct-OAuth publisher, so an account can be connected without leaving the app. Publishing itself now supports **text-only posts** (LinkedIn / X / Threads) and **LinkedIn image & video** uploads via the LinkedIn Assets API. `GET /api/v1/channels` exposes **`can_publish`** per channel so an API client can tell an inbox-only channel (e.g. Telegram) from a publishable one.
- **Self-healing reconnects.** Reconnecting a channel now auto-removes the stale pre-migration row it supersedes: a channel keyed by a vanity handle instead of the provider's API id can't publish and is flagged `needs_reauth`; the reconnect mints a correct row and **soft-deletes the handle-keyed orphan** for the same account (X, Threads, YouTube — matched on the platform-unique @handle, scoped to `needs_reauth` rows only, never touching a live channel).
- **Final re-auth reminder.** In addition to the one alert sent when a channel first flips `needs_reauth` (~7 days before a token expires), a second **higher-priority** `channel_reauth_urgent` alert now goes out ~24h before the token hard-expires if the channel still hasn't been reconnected — sent **once per expiry** (self-resetting after a reconnect), so a slow reconnect can't silently lose the channel. Especially relevant for LinkedIn, whose token can't be refreshed programmatically and requires a manual reconnect.
- **Post-level `title`** is reachable through the posts API, enabling **YouTube publishing** via the API (title is required there).

### Changed
- **X/Twitter is keyed consistently as the `twitter` platform** across the publish path and the OAuth connect flow (the publish provider is `x`, aliased both ways), fixing X connect and media-format resolution.
- **OAuth connect-callback failures are now logged** with context instead of being silently swallowed behind a generic `?error=` redirect, making a failed connect diagnosable.

### Fixed
- **Publishing:** text-only posts are no longer rejected for "no media"; **X media publish now fails loud** instead of silently posting text and dropping the media; blank `video_url` no longer poisons media-URL resolution (`videoUrl:""` masking a real `media_url`).
- **Events:** `post.*` lifecycle events are keyed to the editorial post id, not the delivery id.
- **Contacts:** `contact.updated` is emitted on API / import updates.
- **Inbox:** the conversation-row click spinner no longer reflows the row, and the unread dot no longer overlaps the timestamp.
- **Docs/license:** corrected the `webhook_filtering` feature description.

### Migrations
- `0005_post_title.sql` — adds the post-level `title` column (forward-only, snapshot without drift).

## [0.9.0] - 2026-07-01

### Security
- **Webhook delivery is now secure-by-default.** The SSRF / URL-safety checks are consolidated into one rebinding-safe HTTP client (DNS-resolved, connect-time IP-pinned, TLS-SNI-preserving) shared by media fetching and webhook delivery. Webhook delivery — the channel-alert hook **and** outbound webhooks — now blocks private/loopback/LAN targets by default; set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` to opt in for an internal receiver (e.g. an n8n/ntfy on the same Docker network or LAN). Cloud-metadata and link-local addresses are **always** blocked. **Behavior change:** an existing channel-alert webhook pointing at an internal/private address now needs this flag set.
- **Endpoint-create-time rejection of literal cloud-metadata / link-local targets**, and defence-in-depth neutralization of HTML metacharacters in webhook diagnostic fields.

### Added
- **AI-drafted replies (PRO).** Per channel, two independent toggles turn on AI drafting for **direct messages** and for **public comments** — a comment with only the DM one on replies **privately** (the "comment a keyword, get the link on DM" pattern), only the public one on replies publicly, and both on replies both ways; a genuine DM only ever consults the DM toggle, so it's never drafted (and never billed to the LLM) when only public replies are configured. When no auto-reply rule matches an eligible inbound and AI-draft is on for that surface, an LLM prepares a **draft** reply for human approval — plus an on-demand **"Generate reply"** button in the inbox. Drafts are reviewed, edited, accepted, rejected, or deleted entirely straight in the inbox thread (and the Approvals tab, which also gained inline editing); rule-based **"hold for approval"** replies now surface in the inbox too. A drafted reply appears automatically once the LLM finishes (a self-terminating poll with a "generating…" spinner) — no manual refresh, including when a second draft is requested while an earlier one is still awaiting review. **Never auto-sent by default** — optional per-channel auto-send toggles (DM / public, default off, consent-gated). The prompt sees the parent post's caption (resolved locally, or fetched live from the platform for a post published outside PostStack) plus the recent conversation history, and clearly labels what's the caption, what's the incoming message (public comment vs. DM), and which surface the reply is for — identically whether triggered automatically or on demand. Reuses the existing AI provider config (`AI_API_KEY` / `AI_MODEL` / `AI_BASE_URL`, **BYOK**); per-workspace daily budget via `AI_DRAFT_DAILY_LIMIT` (default `0` = unlimited). The prompt override (workspace default + per-channel) is **split into a DM and a public-comment variant**, so each surface can have its own persona/tone. Schema ships inside migration `0004`; existing prod instances apply the idempotent delta scripts under `priv/deploy/` once at deploy (see docs/DEPLOY.md §2.4).
- **AI generation log (PRO).** Settings → Automation now lists recent AI generations (drafts and rephrases) — the exact prompt sent and the exact response (or failure reason) received, each linking straight to the inbox conversation it was generated for.
- **Instagram Business Login** — connect a single Instagram account **directly** (no Facebook page required) via the new **"+ Instagram (messaging)"** button on the Channels page. One account, full capabilities at Meta **Standard Access** (no App Review): publishing, comments, **direct messages**, and follow-gate. Configured per instance with `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` (the **Instagram** app's id/secret — distinct from the Facebook app's `META_APP_ID`/`META_APP_SECRET`). Includes: dual-secret webhook verification (the Meta webhook now verifies signatures from **either** the Facebook or the Instagram app secret), per-account webhook subscription, an in-panel **"Connecting Instagram"** guide with per-channel capability notes, and IG-Login-aware reconnect plus a webhook-subscription panel. PRO features (follow-gate, sequences, manual replies, …) still require a PRO license regardless of how the account is connected.
- **Outbound webhooks management UI** — a dashboard section to manage multiple endpoints: list / add / edit / enable-disable / rotate signing secret / delete, each with its own per-event subscription, per-endpoint **custom headers** (encrypted at rest, e.g. an `Authorization` token for the receiver) and **extra payload fields** merged into every delivered body (with `{{id}} {{type}} {{created_at}}` placeholder support) — the same customization the alert webhook already had. Both are also settable via the `/api/v1/webhooks` API (`headers` on create/PATCH; `header_names` + `extra_payload_fields` on read).
- **Webhook observability.** Every signature-verified payload that hits the Meta endpoint is now durably logged and inspectable — including ones with no classifiable event and the Meta dashboard **"Test"** button. The Webhooks page surfaces an **"Unhandled event types"** panel so genuinely-unrouted inbound shapes are visible instead of silently dropped. The GET handshake and each POST refused before classification (bad signature, too large, unparseable, unknown object) also leave a throttled trace.
- **Instagram `live_comments`** are handled → routed into the comment pipeline with per-account auto-subscribe (previously dropped).
- **Configurable AI rephrase prompt** — a workspace-default rephrase prompt plus a per-rule Tone + Custom-prompt override, with the built-in default shown everywhere it can be overridden.
- **Rich inbox rendering** — incoming message attachments / buttons / quick-replies render as real content instead of an opaque "(attachment)", and outbound interactive content is persisted.
- **AI availability is surfaced end-to-end.** With no AI provider key set, the inbox "Generate reply" buttons are disabled with a notice, the Settings AI-draft / rephrase prompt forms, the per-channel AI-drafted-replies panel, and the rule "Rephrase with AI" fields all show a "no provider configured" banner, and the on-demand draft endpoint refuses with a clear message instead of silently promising a draft that never appears. The API exposes **`ai_configured`** on `GET /api/v1/license` so agents / automations can check it (together with the `ai_draft` / `rephrase` PRO features) before relying on AI.

### Changed
- **Recognized Facebook `feed` noise is logged as `ignored`, not `unhandled`.** The Page editing its own content (video / post / status lifecycle), reactions on comments, and comment edits/removes are still durably recorded but kept out of the "Unhandled event types" surface, so that panel stays focused on genuinely-unrouted shapes.
- **Telemetry phone-home is suppressed for the whole loopback + private / LAN / CGNAT / link-local range**, not just `127.0.0.1` — local and internal deployments never emit a usage report.

### Fixed
- **Landing:** root image assets (hero / showcase) 404 fixed (extension-guarded asset route); the publish animation is data-driven off the real channel list; roadmap lanes corrected.
- **Media fetch** routed through the shared rebinding-safe pinned client (SSRF parity now includes media), with streaming restored — no whole-video buffering and no 15s cap on large uploads.
- **Instagram Business Login hardening** (audit pass): preserve the IG-Login messaging token on a Facebook-side channel upsert and on token refresh; race-safe token-refresh writes; redact secrets before persisting re-auth reasons / `last_error`; truthful per-channel subscription health (no "active, receiving nothing"); correct `message_reactions` field name; IG-Login-only comments/permalink routed to `graph.instagram.com`.
- **Publishing:** IG feed images send `image_url` (not a bare `url`); a benign Meta 400 no longer flags a channel `needs_reauth`.
- **Queue:** a **held** post can now be cancelled (not only a scheduled one).
- **Inbox:** the on-demand **"Generate reply"** button returned "Nothing to reply to yet" on every comment thread — it read the inbound text from the DM store (`messages`) instead of the comment store (`commentLogs`), so it had nothing to work with on the exact case (public/first-touch comment replies) it's most useful for.

## [0.8.6] - 2026-06-28

### Added
- **Lead capture** — capture an email or phone number from a Meta `user_email` / `user_phone_number` quick-reply reply straight onto the contact in your CRM (new `contacts.phone`, per-conversation `awaiting_capture` state), and fire a signed outbound webhook the moment it's captured. New "Lead capture" section on the landing page.
- **Admin panel redesign** — whole-panel visual + UX rework on the existing Hono/HTMX/Alpine stack (no SPA rewrite): a first-class **light mode** (topbar toggle, cookie-persisted, no-FOUC), self-hosted **Geist / Geist Mono** fonts, redesigned compose / inbox / channels / content / queue / contacts / dashboard screens, unified design tokens and an SVG icon sprite, and branded 404/500 pages.
- **Inbox status triage** — Open/Done states with a contact filter chip; comment threads now show the resolved post title instead of the raw post id.
- **Landing visuals** — AI-generated hero / showcase / Open Graph imagery plus scroll-driven section ambience and an igniting "how it works" stepper.

### Changed
- **Telemetry is now fully anonymous.** The opt-out usage report no longer carries any hashed identifier (dropped `domain_hash` and `license_hash`) and coarsens high-entropy host facts into buckets (`cpu_bucket`, `mem_bucket`, `runtime_version_major`; `node_env` removed) — the only remaining identity is the random instance id and the license tier. Receiver-side dedup is now driven by a persisted per-report `report_id` with an atomic claim-then-confirm send gate. See the privacy page for exactly what is shared.

### Fixed
- Telemetry: a brand-new instance's first report now sends reliably (the send gate seeds its `telemetry_state` singleton before claiming, instead of assuming the row exists).

## [0.8.5] - 2026-06-26

### Fixed
- The in-app **"requires PRO" / upgrade** links pointed at a product slug that returned 404; they now link to the live plans page (`/v/poststack-plans`).

### Changed
- Landing page and README now make explicit that running PostStack on **your own** accounts needs **no verified/approved Meta app** and no Google/Telegram identity verification — only standard developer-app configuration. Added a Meta **access-levels** reference (what needs App Review and what doesn't), a one-token **System User** setup guide, and a note that the Meta app must be in **Live** mode (a toggle, not a review) for production webhooks.

## [0.8.4] - 2026-06-26

### Added
- **Outbound webhooks** — subscribe an external URL to workspace events and receive a signed POST when they happen. HMAC-SHA256 signatures (`t=…,v1=…` over `timestamp.body`) with dual-secret rotation, idempotent fan-out, automatic retry with dead-lettering, and an SSRF-guarded dispatcher. Managed via `/api/v1/webhooks` (CRUD + `rotate-secret`). Requires a PRO license.
- **Bulk contacts create/import** via the API, plus migration guides for moving an existing contact base in.
- **Rule action `add_tags`** — auto-tag a contact when an inbound message matches a rule.
- **Tag edit & delete** via `PATCH`/`DELETE /api/v1/tags/{id}`, completing tag CRUD.
- `contact.created` event, emitted when a new contact is first resolved or imported.

### Changed
- **Unified API error contract** across all `/api/v1` endpoints: `error.code` is now lowercase snake_case; `validation_error` carries `details: [{ path, message }]`; `pro_required` carries `{ feature, upgrade_url }`. List pagination meta is `{ has_more, next_cursor }`.

## [0.8.3] - 2026-06-25

### Changed
- Landing page now distinguishes **messaging channels** (Facebook, Instagram, YouTube, Telegram, Gmail — full inbox + auto-reply) from **publishing channels** (TikTok, X, LinkedIn, Threads — schedule & post only). Previously the latter were shown as "more coming", implying inbox support that those platforms' APIs do not allow. Roadmap and FAQ reworded to match; the genuinely-upcoming messaging channels are WhatsApp, Email (IMAP/SMTP), SMS and Discord.

## [0.8.2] - 2026-06-25

### Changed
- Anonymous telemetry is no longer sent from a non-deployment host (localhost, loopback, `0.0.0.0`, `*.local`). Only a real deployment domain reports in, so the public fleet's instance count isn't inflated by local development, CI or test runs. A genuine self-host on a domain is unaffected.

### Dependencies
- Bumped hono 4.12.27, sharp 0.35.2, dotenv 17.4.2, @types/node, typescript-eslint, actions/checkout v7, trufflehog 3.95.6.

## [0.8.1] - 2026-06-25

### Fixed
- Telegram inbound now sets the contact's display name from the sender's name (carried inline in the webhook), instead of leaving a brand-new Telegram contact showing as a bare chat id.

### Changed
- Fleet-stats card relabelled to **Avg. auto-reply time** — the metric measures the time from an inbound message to a rule/sequence auto-reply being sent (it is never set by a human reply), so the label now says what it is.

## [0.8.0] - 2026-06-24

### Added
- **Gmail channel** — connect a Gmail mailbox as a two-way reply/inbox channel. Filtered ingest via a per-mailbox Gmail search query (labels, `from:`, `subject:`, …; default `in:inbox`), unified inbox showing the email subject + sender, threaded replies, and the full auto-reply rules + approval workflow. Read-only on the mailbox (OAuth scopes `gmail.readonly` + `gmail.send`); ingested by a cron poller, forward-only on connect (no inbox backfill). See README → Gmail Setup.
- Pluggable `EmailProvider` base class so further mailbox providers (IMAP/SMTP, Outlook, …) can be added as a single provider class. See `docs/ADDING_A_MAILBOX_PROVIDER.md`.

### Changed
- Inbox conversation list now shows the email subject for email threads.
- Telemetry's configured-platforms list is registry-driven — newly added channels self-register without touching the collector.
- On-demand OAuth token refresh now also runs inside the email poll (shared with the send path), and a refreshed token's new expiry is surfaced on the channel.

## [0.7.11] - 2026-06-22

### Fixed

- **Webhook subscriptions panel no longer flags a Facebook page as permanently “Missing 1 field(s).”** The required Facebook page-field set listed `messaging_optins`, but PostStack has no handler for opt-in events and Meta doesn’t durably keep that field in a page’s subscription — so clicking “Fix” cleared the warning only until the next live check, when it returned. The required set now contains only the fields PostStack actually consumes (matching the Instagram set), so the subscription health check is accurate and the warning stays cleared. Regression tests assert `messaging_optins` is neither required nor sent in the subscribe request.

## [0.7.10] - 2026-06-22

### Changed

- **Login/register captcha is now invisible.** The altcha widget no longer shows an “I’m not a robot” checkbox. It stays hidden and solves its proof-of-work in the background as soon as the sign-in form gains focus (`auto="onfocus"`), then submits the token with the form — no click required. The browser e2e was updated to drive this invisible flow (and still fails if the CSP blocks the worker).

## [0.7.9] - 2026-06-21

### Fixed

- **Sign-in no longer hangs on “Verifying…”.** The login/register captcha widget runs its proof-of-work in a `blob:` web worker. The app CSP tightened in 0.7.8 declared no `worker-src`, so the worker fell back to `default-src 'self'` and was blocked — the captcha never completed and nobody could sign in. Added `worker-src 'self' blob:`. A test now asserts the served `/login` page is delivered under a CSP the captcha widget can actually run in, so this can't silently regress again.

## [0.7.8] - 2026-06-21

### Changed

- **Scope the relaxed CSP to the marketing landing only.** The analytics/telemetry/webfont allowances added in 0.7.6–0.7.7 were applied app-wide; they now apply only to the landing's HTML documents (`/`, `/privacy`). The dashboard, API and static assets keep a tight policy (`connect-src 'self'`, `font-src 'self'`, no third-party analytics hosts).

## [0.7.7] - 2026-06-21

### Fixed

- **Landing: webfonts no longer blocked by CSP.** The landing inlines its fonts as base64 `data:` URIs, which `font-src 'self'` blocked (the page silently fell back to system fonts). `font-src` now allows `data:`.

## [0.7.6] - 2026-06-21

### Fixed

- **Landing: Content-Security-Policy now allows everything the landing loads.** Building on 0.7.5 (which only unblocked the telemetry fetch), the CSP now also allows the analytics the landing actually loads at runtime — Umami (`stats.techskills.academy`, script + beacon) and Google Tag Manager (gtm.js + GA/server-side collection) — but only the hosts that are configured (`LANDING_UMAMI_WEBSITE_ID` / `LANDING_GTM_ID`), so self-hosters without analytics keep a tight policy. The “Live fleet” stats and analytics were previously blocked by CSP and silently failed.

## [0.7.5] - 2026-06-21

### Fixed

- **Landing: the “Live fleet” stats now actually appear.** The section fetches the public telemetry endpoint client-side, but the app’s Content-Security-Policy (`connect-src 'self'`) silently blocked the cross-origin request, so the section stayed hidden. `connect-src` now allows `https://telemetry.techskills.academy`. (Completed in 0.7.6, which also unblocks analytics.)

## [0.7.4] - 2026-06-21

### Fixed

- **Landing: point app links at the real domain.** The marketing site referenced a separate `app.poststack.techskills.academy` host that does not exist (its “Open the app” links were dead). The app and its marketing page are a single deployment on one domain, so those links now point at `https://poststack.techskills.academy/login` and the FAQ wording was corrected.

## [0.7.3] - 2026-06-21

### Added

- **Landing: per-platform fleet breakdown.** The “Live fleet” section now shows a per-platform breakdown of connected channels (animated bars with platform glyphs) alongside the headline counters, drawn from the public telemetry endpoint’s aggregate data. Reveals only when there are reporting instances.

### Changed

- **Landing: privacy page now discloses telemetry.** Added an “Anonymous usage telemetry” section to the privacy page (what an aggregate snapshot contains, what it never contains, the opt-out env var, and a link to `docs/PRIVACY.md`); the fleet section deep-links to it. Mobile fleet cards render 2-up.

## [0.7.2] - 2026-06-20

### Added

- **Dashboard stats caching.** The webhook and engagement stats tiles now reuse their last computed aggregate for a short window instead of re-scanning the underlying tables on every dashboard load. Configurable via `STATS_CACHE_TTL_MS` (default 30000 ms; set `0` to always compute live). No schema change.

### Changed

- **Self-hosting docs.** Sharpened the README + deploy guide for self-hosters (prebuilt images, HTTPS-in-front guidance, Meta OAuth redirect URIs).

## [0.7.1] - 2026-06-19

### Added

- **Telemetry: per-platform breakdown.** The anonymous daily usage snapshot now includes a per-platform breakdown of messages sent and webhooks processed (and comment replies) — counts only, grouped by platform (e.g. Facebook, Instagram). Still no message content, contact data, tokens, or secrets.

## [0.7.0] - 2026-06-19

### Added

- **Landing: TechSkills Academy ecosystem footer.** The marketing footer links back to the hub ("Part of the TechSkills Academy ecosystem · All tools · Open source"), per the ecosystem-footer standard.
- **Landing: cookie consent + privacy.** A consent manager (vanilla-cookieconsent) with "Cookies" and "Privacy" footer links and a `/privacy` page (now served by the app).
- **Landing: runtime-configured, privacy-first analytics.** Cookieless Umami + optional server-side GTM (GA4 + Meta CAPI). The app injects the config (`window.__POSTSTACK_ANALYTICS__`) into the served HTML from its environment — nothing is baked into the image. Set `LANDING_UMAMI_WEBSITE_ID` / `LANDING_GTM_ID` (+ optional `LANDING_UMAMI_SRC`) to enable; unset (e.g. on staging) ⇒ zero trackers, no banner. Self-hosters point it at their own analytics. Umami is cookieless; GTM loads only after consent.
- **Response-time metrics.** PostStack now records how quickly each inbound comment/DM is handled: webhook processing time and time-to-first-reply (intentional sequence delays excluded — only immediate replies are timed). View per-platform answer rate and average first-reply time on the overview, or via `GET /api/v1/stats/response-times` (scope `stats:read`). Metrics roll up daily and survive history compaction.
- **Anonymous usage telemetry (opt-out).** Self-hosted instances send the maintainer an anonymous daily snapshot — a random instance id, a salted hash of the domain (never the domain itself), deployment shape (versions, platform/integration on-off flags), and aggregate counts — to inform the roadmap. **No message content, contact data, tokens, or secrets are ever sent.** Enabled by default; disable with `POSTSTACK_TELEMETRY_DISABLED=true`, or repoint with `TELEMETRY_URL`. See [`docs/PRIVACY.md`](docs/PRIVACY.md).

## [0.6.1] - 2026-06-18

### Changed

- **Dependency bumps.** graphile-worker 0.17, zod 4.4, pg 8.21, @hono/node-server 2.0.5, @playwright/test 1.61, and the Docker build GitHub Actions (build-push v7, setup-buildx v4, login v4). No functional changes.

## [0.6.0] - 2026-06-18

### Added

- **Auto-Story templates.** Auto-published Story cards now use a selectable template — `framed`, `phone`, `fullbleed` or `classic` — chosen per brand, styled with the brand's accent + name, with a live preview on the Brands page. (Custom/imported templates are a planned PRO extension.)
- **AI rephrasing for any OpenAI-compatible provider.** Provider-neutral settings (`AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL`; legacy `OPENAI_*` still honored) so you can point rephrasing at OpenAI, OpenRouter, Groq, a local Ollama, etc. A "rephrase with AI" toggle is now available directly in the rule editor.
- **Approvals: public comment + DM together.** A comment-triggered rule (`reply_mode` comment/both) held for approval now parks BOTH the public comment reply and the DM, and approving sends both. Approvals also gained a "Recently resolved" history (sent/rejected) and an "open in inbox" deep-link.
- **Inbox search & date filters.** Filter conversations by contact name, a rolling date window, or a custom from–to range.

### Changed

- **Approvals redesigned** into scannable cards showing who the reply goes to, the triggering message, and the exact comment/DM that will be sent.
- **Settings reorganized into tabs** (Account · API keys · License · Integrations · Sources · Automation · Data); Sources and API keys now live under Settings. The Webhooks page is reorganized into tabs. Credential rows redesigned for readability.
- **`.env.example`** rewritten to document every supported variable.

## [0.5.0] - 2026-06-17

### Added

- **Marketing homepage.** `poststack.techskills.academy` now serves the PostStack landing page at `/` (anonymous visitors see the marketing site; logged-in users go straight to the panel). The app, its login, and all OAuth/webhook endpoints keep their existing URLs — no domain change.
- **PostStack PRO licenses on sale.** Two purchasable licenses wired into the landing: PRO annual and a one-time Lifetime, with introductory launch pricing through 31 Jul 2026. A self-hosted install validates a license from the whole PostStack product family out of the box.

### Added

- **Automatic history compaction.** Webhook events and post reactions older than HISTORY_RETENTION_DAYS (default 60) are rolled into compact aggregates and deleted, keeping the database small on shared/limited Postgres — all-time counts and the Engagement view stay correct (only raw payloads and reactor identity are dropped). Set HISTORY_RETENTION_DAYS=0 to keep everything.

## [0.4.32] - 2026-06-17

### Changed

- **Brand limit is now enforced at runtime, not just when creating a brand.** On the free plan an instance that already had several brands (from a seed, migration, or a downgrade from Pro) kept publishing through all of them. Now brands beyond the plan's limit are shown as **🔒 PRO** on the Brands page (still visible, with an upgrade link) and are excluded from composing and publishing — the oldest brand stays active. Licensed plans are unaffected (unlimited brands).

### Fixed

- A stored license token that can no longer be decrypted (e.g. after rotating `ENCRYPTION_KEY`) no longer breaks the license check — it now falls back to the free plan instead of erroring, so publishing keeps working.

## [0.4.31] - 2026-06-17

### Added

- **More credentials configurable in Settings** (extends the Meta-only support): Google/YouTube OAuth (client id + secret), AI rephrase (OpenAI-compatible API key, base URL, model), the channel-alert and ReelStack webhook secrets, and the ALTCHA CAPTCHA key. Each is stored encrypted, overrides its env var, and is grouped by integration in Settings — set them from the dashboard instead of editing `.env`.

### Changed

- **Smoother UI motion.** Page navigations and htmx swaps now use the View Transitions API where supported (disabled under reduced-motion), and the binary on/off toggles render as switches.

### Internal

- Deploy housekeeping prunes unused images aggressively (the test host had been filling up with old tagged images); added publishing-layer Graph-API-version contract tests; squashed the migrations into a single baseline (pre-release).

## [0.4.30] - 2026-06-17

### Added

- **Set your Meta app credentials in the dashboard (no more editing `.env`).** Settings → *Meta App configuration → Your credentials* lets you paste your **App ID**, **App Secret**, and **Webhook Verify Token** straight into the app. Values are stored **encrypted** (AES-256-GCM) and a value set here **overrides** the matching environment variable, taking effect without a redeploy. Secrets are never shown back — only a masked "set" indicator — and a *Clear* button reverts a field to its env var. Existing env-based deploys keep working unchanged (a key with no dashboard value falls back to its env var). Foundation is generic — more credential groups (Google/YouTube, AI, webhooks) will follow on the same mechanism.

## [0.4.28] - 2026-06-17

### Changed

- **Relicensed from AGPL-3.0 to the Elastic License 2.0 (source-available).** You can still self-host, use, modify, and redistribute PostStack freely; the new limits are that you may not offer it to third parties as a hosted/managed service and may not circumvent the license-key functionality. Added a Contributor License Agreement (`CLA.md`) that lets the project relicense in the future (e.g. to a more permissive license).
- **Repositioned the project as "PostStack"** — a self-hosted social media *management* platform (publishing & scheduling + inbox auto-replies + drip sequences + CRM), not just an inbox-automation / ManyChat alternative. Updated README, CONTRIBUTING, API docs, and the package description accordingly.

## [0.4.27] - 2026-06-17

### Changed

- **Filters apply instantly — no "Apply" click.** The filter bars on Content, Channels and Queue now apply on interaction (selects on change, the search box debounced as you type), like the inbox. The redundant "Apply" button is hidden (kept as a no-JS fallback).
- **Content status filter is now a dropdown built from your actual statuses** instead of a free-text box you had to type into. Statuses are open-set (NocoDB import), so the options are derived from the statuses present in your workspace (plus a deep-linked value is always included).

## [0.4.26] - 2026-06-17

### Changed

- **Auto-Story and the automatic First comment are now PRO features** (publishing area). On a free instance the channel panels show a "🔒 (PRO)" upgrade prompt instead of the controls, the compose per-post overrides are hidden, and — the authoritative gate — the publish worker never enqueues a Story or first-comment for an unlicensed instance even if a toggle was left on from a lapsed license.

### Fixed

- **"Published posts" (and "Queue →") in the channel view now filter to that channel.** They linked to the unfiltered `/queue`; they now carry `?channel=<id>` so you see only that channel's posts (the queue already supported the filter).

## [0.4.25] - 2026-06-17

### Fixed

- **Channel Auto-Story (and First comment) toggles now update in place — no page reload.** Their forms targeted `#ch-detail-head`, but the panels (button + "Currently on/off" status) live in separate sections, so toggling left them stale until a manual refresh. The actions now return the affected panel as an htmx out-of-band swap, so the label/status flip immediately alongside the toast.

### Added

- **In-flight feedback on every action.** Any control issuing an htmx request now shows a spinner, dims, and blocks re-clicks until the request completes — no more "dead" clicks where nothing visibly happens. Applies app-wide via a single `.htmx-request` style.

## [0.4.24] - 2026-06-17

### Fixed

- **Publishing now uses the same Graph API version as messaging.** The publishing layer (`providers/meta.ts` — post/reel/photo/video/story publish, media containers, token introspection) had a **hardcoded `v21.0`** while the inbound/messaging layer was on `v25.0`, so bumping `META_API_VERSION` silently left publishing two years behind. The publishing layer now derives its version from the single source of truth (`GRAPH_API_BASE`), and a guard test fails the build if any Meta module reintroduces a hardcoded version literal.

### Added

- **Meta Graph API version-bump verification.** `META_API_VERSION` lives in one place (`src/lib/platforms/constants.ts`). Two new tools de-risk bumping it:
  - A **single-source-of-truth guard test** — fails if any platform/provider module hardcodes a `graph.facebook.com/vNN.N` literal instead of `GRAPH_API_BASE`.
  - A **live version-probe** (`scripts/meta-version-probe.ts`, `npm run probe:meta`) — hits the real Graph API on a target version with real tokens and reports a deterministic PASS/FAIL per endpoint/field our parsers depend on (debug_token, `/me`, page node, `subscribed_apps`, feed, IG identity + follow check, and an opt-in publish→first-comment→DM→delete write cycle). Env-gated (skips cleanly without creds), exit code reflects failures — run it before bumping to see exactly what changed.

## [0.4.23] - 2026-06-17

### Added

- **Rules can enroll a contact into a drip sequence.** A rule's response type can now be **"Enroll in a drip sequence"** (`response_type: "sequence"` + `response_config.sequence_id`): when the trigger (DM/comment keyword, postback, welcome, reaction, …) fires, the matched contact is enrolled into the chosen sequence and its first step is scheduled. Enrollment is once-per-contact (idempotent), respects the rule's cooldown/cap, and is gated to the `sequences` PRO feature. Previously a `sequence` rule was a no-op placeholder the API rejected.
  - **Rules UI**: the response picker offers the sequence option (with a sequence selector) on create *and* edit; the rule list shows `🧵 enroll → <sequence>`.
  - **Compose**: a comment auto-reply can choose **"Enroll in a drip sequence"** instead of sending a DM — the publish loop-back provisions a `sequence` rule scoped to the published media.
  - **API**: `POST`/`PATCH /api/v1/rules` accept `sequence` and validate that `sequence_id` points at an *active* sequence in the workspace (422 otherwise). The enroll endpoint and the rule engine now share one transactional-outbox enrollment helper.

## [0.4.22] - 2026-06-17

### Fixed

- **Comment → DM auto-reply no longer leaves a duplicate row in the thread.** The private-reply send returned no message id, so the inbound echo of our own DM was logged as a second outbound message (cosmetic — the recipient still got a single DM). `sendPrivateReply` now returns the Graph `message_id` and the worker stores it, so the echo dedups correctly.

## [0.4.21] - 2026-06-16

### Added

- **Unified Compose.** The composer is now a single screen to author *and* publish a post with every content automation wired in:
  - Per-platform **Automation** section — **first comment** (auto-posted under the post), **Auto-Story** (share to Story on publish, Meta), and **comment-keyword → DM auto-reply** — each capability-gated to the platforms that support it and stored on the post (`first_comment`, `auto_story`, `auto_reply`).
  - **Publish section** — Save as draft, Publish now, or Schedule, straight from the composer (each post goes to its brand-resolved channel; the automations fire on publish).
- Per-post overrides flow through the publish request, so a post can override the channel-level first-comment / Auto-Story defaults.

## [0.4.20] - 2026-06-16

### Added

- **Contact names in the inbox.** Meta DM webhooks deliver only the sender's PSID/IGSID, so a new contact showed as a raw numeric id. The inbox now resolves the sender's public profile (name + avatar; username on Instagram) via the Meta User Profile API when a contact is first created, and displays the name. Best-effort — a failed lookup never blocks message processing, and an existing name/avatar is never overwritten.

## [0.4.19] - 2026-06-16

### Added

- **Meta 24h messaging-window handling.** A manual human reply sent after Meta's 24-hour standard messaging window now goes out with the `HUMAN_AGENT` message tag (allowed up to 7 days) instead of being rejected (`#10` / subcode `2018278`). Automated rule replies stay on `RESPONSE` (bots may not use `HUMAN_AGENT`, and they fire inside the window anyway).
- **Inbox window indicator.** The reply composer shows a heads-up when the window is closing or closed: "24h reply window closes in Xh", "24h window closed — sending as a human-agent message (allowed up to 7 days)", or "outside the 7-day messaging window — Meta will likely reject this reply". Informational only — it never blocks sending.

## [0.4.18] - 2026-06-16

### Fixed

- **License revocation now actually works.** The CRL consumer compared a token's raw `order` claim against an `orders` field the seller never publishes, so a revoked (e.g. refunded) license was never refused. It now hashes the `order` (SHA-256) and matches against the published `order_hashes`.

### Changed

- Consume the revocation list as a **k-anonymity prefix range query**: the gate sends only a short hex prefix of `SHA-256(order)` and checks full-hash membership locally, so the server never sees the full hash or the total revocation count. Cache is keyed per prefix bucket; fail-open semantics on a CRL outage are unchanged (never lock out a paying customer).

## [0.1.0] - 2026-06-06

First public release.

### Added

- Facebook Pages and Instagram Business OAuth channel connection, plus a manual System-User token mode for non-expiring connections
- Meta webhook receiver with HMAC-SHA256 signature verification and per-channel secrets
- Auto-reply rule engine with triggers for keyword, comment keyword, postback, welcome, story reply, story mention, emoji reaction, and fallback/default -- with per-contact cooldown
- Comment automation: reply publicly under the comment, send a private DM (Meta `private_replies`) on first touch, or both -- scoped to a specific post or all posts, on Facebook and Instagram
- Optional AI rephrasing of any reply (including a random pool) via an OpenAI-compatible endpoint
- Live inbox: conversation list, message thread, manual reply, mark read / close / pause automation
- Drip sequences with configurable per-step delays and API-driven enrollment
- Contacts CRM with full-text search, color-coded tags, and subscription state
- API key management and automatic OAuth token refresh
- API-first REST surface at `/api/v1/*` with Bearer auth and interactive Scalar docs at `/api/docs`
- Channel health detection (auth failures flag `needs_reauth`) with optional outbound alert webhook, plus a circuit breaker that parks and drains outbound traffic during an outage
- Message retention pruning and an append-only audit log
- Docker Compose one-command startup; production compose with nginx + pre-built GHCR images
- Optional NocoDB integration (spreadsheet view of all data)

### Architecture

- Web and worker run on **Hono** + **Bun**; UI is server-rendered `hono/html` with htmx + Alpine (no client framework)
- **PostgreSQL** + **Drizzle ORM**; **graphile-worker** for the job queue -- no Redis (rate limiting, JWT denylist, and outgoing-message idempotency are all Postgres-backed)
- OAuth tokens encrypted at rest with AES-256-GCM

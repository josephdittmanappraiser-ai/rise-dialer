# Rise Locating (Instagram DMs + pipeline)

Rise Apartments HTX's own ManyChat-style Instagram assistant. It runs on Railway next to Rise Dialer and uses the **official Instagram API (Instagram Login)**. It never logs in as a person or scrapes, which is what keeps accounts from getting flagged.

## What it does
- **Comment keywords → DM.** Someone comments a keyword (e.g. `LOFT`) on a reel or post. They get a public reply ("Sent you a DM! 📩") and a private DM.
- **DM keywords.** The same keywords work when someone DMs them.
- **Claude handles the conversation.** It answers questions and collects move date, budget, bedrooms, area, name and phone, one question at a time. Each keyword has a "what Claude should know about this post" box for listing details.
- **Leads → Pipedrive.** Once a lead has a phone number plus a move date, area, budget or bedroom count, the bot creates the Person and a Lead (or a Deal in a set stage) with a note of everything collected. It also posts to Slack.
- **Team takeover.** If someone replies from the Instagram app or the dashboard, the AI stops replying to that chat. Turn it back on with the "AI replying" switch. Claude also hands off when someone asks for a person.
- **One follow-up.** If someone goes quiet, they get one nudge (default after 4 hours), only while Instagram's 24-hour window is still open.
- **Rules it follows.** Replies only go out within 24 hours of the person's last message. Each comment gets one DM. "Stop" closes the chat.

## Railway variables
| Variable | What |
|---|---|
| `IG_APP_ID` / `IG_APP_SECRET` | Meta app → Instagram → API setup with Instagram login → Instagram app ID / secret |
| `ANTHROPIC_API_KEY` | Claude key (shared with Rise Dialer) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Dashboard login (shared with Rise Dialer) |
| `PIPEDRIVE_API_TOKEN` | Pipedrive → Personal preferences → API |
| `PIPEDRIVE_STAGE_ID` *(optional)* | Create Deals in this stage instead of Leads |
| `PIPEDRIVE_PIPELINE_ID`, `PIPEDRIVE_OWNER_ID` *(optional)* | Pipeline / owner for new records |
| `SLACK_WEBHOOK_URL` *(optional)* | Slack incoming webhook for lead alerts |
| `AI_MODEL` *(optional)* | Default `claude-sonnet-5-5` |
| `BUSINESS_NAME` | Rise Apartments HTX |

A volume mounted at `/data` holds the database.

## Meta setup (once)
1. The Instagram account must be a **Business** (or Creator) account: Instagram → Settings → Account type and tools.
2. Go to developers.facebook.com and choose **Create app**. Pick the **Instagram** use case ("Manage messaging & content on Instagram") and the Business app type.
3. Open **Instagram → API setup with Instagram login**:
   - Copy the **Instagram app ID** and **app secret** into Railway as `IG_APP_ID` and `IG_APP_SECRET`.
   - Under **Configure webhooks**, paste the callback URL and verify token from the dashboard's Settings page. Then subscribe to `comments`, `messages` and `messaging_postbacks`.
   - Under **Set up Instagram business login**, add the dashboard's OAuth redirect URI.
4. In the dashboard, go to Settings and click **Connect Instagram**. Log in as the Instagram account and approve.
5. **Go live.** While the app is in Development mode it only works with people who have a role on the app. To answer the public, submit **App Review** for `instagram_business_manage_messages` and `instagram_business_manage_comments` (Advanced Access) and complete Business Verification. Then switch the app to Live.

## Tests
`npm test` runs the whole flow against fake Instagram, Pipedrive and Slack servers.

## Pipeline (CRM)
A Pipedrive-style board for the locating business: stages, drag-and-drop, filters (search, stage, status, source, area, beds, budget, moving in 30 days, waiting on us, needs a person) and a list view.

- **Each deal** has a **Call in JustCall** button, which opens JustCall's dialer with the number filled in. It also shows the full text thread, live, plus lead, tour, lease and invoice fields, notes and activity.
- **Instagram → texting.** When the Instagram assistant gets a phone number, the person becomes a deal in **New lead**, and its intro text goes out from the JustCall line.
- **Stage texts and follow-ups** are plain rules, edited on the **Stages** page. Entering a stage sends that stage's text, and follow-ups repeat every N days until the person replies. Automated texts only go out during `TEXT_HOURS` (default 9–20 Central).
- **AI texting.** Claude (`AI_SMS_MODEL`, default `claude-haiku-5-5`) answers texts. It looks up properties in Airtable, sends matching apartments, collects tour times and moves the deal along. When a person needs to step in, it hands off and posts to Slack. A teammate texting from JustCall or the dashboard turns the AI off for that lead.
- **STOP** marks the person "do not text".
- **Collections.** An invoice that is still unpaid 6 months after it was sent moves the deal to **Collections** and posts to Slack.

| Variable | What |
|---|---|
| `JUSTCALL_API_KEY` / `JUSTCALL_API_SECRET` | JustCall → Settings → Developers → API key and secret |
| `JUSTCALL_NUMBER` | The apartment line, e.g. `+18325551234` (comma-separate several; texts go out from the first) |
| `AIRTABLE_TOKEN` | Airtable personal access token with `data.records:read` on the property base |
| `AIRTABLE_BASE_ID` / `AIRTABLE_TABLE` (/ `AIRTABLE_VIEW`) | The property list the AI searches |
| `TEXT_HOURS`, `AI_SMS_MODEL`, `AUTO_CREATE_FROM_TEXT` | Optional |

JustCall webhook: in JustCall → Settings → Webhooks, add the URL shown on the dashboard's Settings page for **SMS Received**, **SMS Sent** and **SMS Status Updated**.

## Invoices, guest cards, import, backups, Claude connector
- **Invoices (Invoices tab).** These are commission invoices billed to the property, kept separate from the appraisal/PA invoice app. Create one from a deal: the amount is rent × commission %, and the invoice includes the resident, unit and move-in date. Email it to the property; the email links to a printable invoice page. A reminder email goes out every 14 days while it's unpaid. If it's still unpaid 6 months after it was sent, it moves to **Collections** and Slack gets an alert. Marking it paid also marks the deal won. Company details, the invoice prefix and payment terms are on the Settings page.
- **Guest cards.** Click "Guest card" on a deal, or it's emailed automatically when the deal moves to "Tour scheduled" and the property's email is filled in.
- **Email** uses any SMTP account: `SMTP_HOST`, `SMTP_PORT` (465), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, and optionally `MAIL_BCC`. For Gmail or Workspace, use `smtp.gmail.com` with an app password.
- **Import from Pipedrive (Settings).** Upload the Pipedrive deals CSV export. You get a preview first. Columns are matched automatically, missing stages are created, deals are merged by phone, and no texts are sent.
- **Backups.** The database is copied every night, and the last 14 copies are kept on the volume. Railway also snapshots the volume on its own schedule. From Settings you can download a full backup or export deals and invoices as CSV at any time.
- **Claude connector (MCP).** The link is shown on the Settings page. Add it in Claude as a custom connector to work the pipeline, text leads, send invoices and guest cards, search properties and edit Instagram keywords.

## AI page (control center)

The **AI** tab runs the AI side of the business in one place. It checks every 2 minutes and every time the page opens.

- **Master switches** for the texting AI and the Instagram AI. Off means no AI replies go out; anyone who writes in gets flagged and Slack is told. Turning texting back on answers anyone still waiting from the last 24 hours.
- **Flags**, each with one-tap actions:
  - *Needs a person*: the AI handed off. Clears on its own when someone replies or the AI is turned back on.
  - *Waiting on us*: a lead wrote in and nobody (person or AI) answered within the set minutes (default 60). Instagram chats show how long is left in Meta's 24-hour window. Slack gets one alert per wait.
  - *Tours & guest cards*: tour not confirmed with the property, guest card not sent (and why), tour time already passed. A new tour time needs confirming again.
  - *AI mistakes*: every AI message is checked. Prices and specials must match what the property list returned for that reply; cash back must read “up to $500, depending on the place they pick”; no claiming to be a person; no “your tour is confirmed”; no long messages or markdown; no prices on Instagram. Serious ones alert Slack.
- **AI on/off per lead**, a list of every lead with the AI paused, and a search to pause one.
- **How the AI is doing**: replies, median reply time, hand-off rate, Instagram numbers captured, tours booked by the AI, mistakes per 100 replies, cost (from real token use × the prices on the page), a daily chart and the lead funnel.

The Claude connector has `ai_flags`, `resolve_ai_flag` and `set_ai_switch` for the same things.

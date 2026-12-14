# Rise Instagram DMs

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

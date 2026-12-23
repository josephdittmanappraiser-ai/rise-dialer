# Rise Dialer

Your own JustCall-style phone system, built on Twilio, with Claude running the AI calls.

**What it does**
- **Logins for each person.** Everyone on the team gets their own login, browser phone and caller ID. No more sharing one seat.
- **Tracked-only teammates.** Add someone with just a name and cell, with no email. They get no login and can't see anything. Their calls (forwarding numbers, ring groups) are logged under their name so you can watch what they do. Give them an email + password later if they ever need to log in.
- **Every phone rings separately.** When a number rings the team, the caller waits on hold hearing ringing while each teammate's app and cell get their own call. A cell that's busy, off, or answered by its voicemail only drops that one phone; everyone else keeps ringing. The first person to answer in the app or press 1 on their cell gets the caller, and the rest stop ringing. If nobody takes it within about 30 seconds (or every phone declines), the caller goes to the AI backup or voicemail. A caller's own cell is never rung (it's busy). Cells see the business number calling; the prompt says who's on the line.
- **Calls ring cell phones, not just the app.** Every number has **Ring cell phones too** (on by default): when it rings the team, everyone with a cell saved also gets a call on their cell. They hear "Business call from … press 1 to take it," so a cell's voicemail can't grab the call. Teammates with no login always ring on their cell.
- **Every call a person takes is transcribed.** Team calls answered in the app or on a cell, browser-phone calls, "Ring my cell" calls and forwarded calls all get a live two-sided transcript, a Claude summary and a recording, logged under whoever took the call.
- **Browser softphone.** Call and answer from the dashboard, with mute, keypad, recording and a call log. There's also a **Ring my cell** button: it calls your cell first, then connects you to the other person, and the business number shows as the caller ID.
- **Shared text inbox.** Two-way SMS/MMS by conversation, with live updates, unread counts, delivery status and contacts.
- **AI voice agents.** Claude does the thinking. The voice is either ElevenLabs (through Twilio ConversationRelay, the default) or Cartesia (default voice "Paige"; see *Cartesia voices* below). They can:
  - answer an "AI line", or pick up when nobody answers
  - make outbound calls you start (or Claude starts), with instructions for that one call
  - take messages, transfer to a person, send the caller a text, work through phone menus (IVR), and leave voicemails
  - write a transcript, a summary, an outcome and a follow-up for every AI call, and post it to Slack if you turn that on
- **Inspection scheduling calls.** The "Inspection scheduler" agent calls homeowners to confirm or reschedule appraisal inspections. It says it's an automated assistant for Texas Insurance Appraisals, offers only the backup times you give it, and saves a result on every call (confirmed, new time agreed, wants to reschedule, left voicemail, wrong number, do not call, needs a person) that Claude can read and put on the calendar.
- **Voicemail.** Outbound AI calls let the other side speak first. If a voicemail greeting plays, the AI stays quiet, waits for the beep (or 5 seconds of quiet), leaves its whole message, then hangs up. "Left voicemail" is only recorded once the message has fully played.
- **Calling safeguards.** Anyone who asks not to be called goes on a do-not-call list, and AI calls to them are refused. Outbound AI calls are only placed between 8 AM and 9 PM Central (change with `AI_CALL_HOURS`, e.g. `9-20`).
- **AI answers when nobody picks up.** Per number: if nobody answers in about 30 seconds, an AI agent (the Receptionist unless you pick another) answers instead of voicemail. It takes a message, transfers, or texts the caller. On forwarding numbers the person answering must press 1 while this is on, so their cell's voicemail can't take the call before the AI.
- **Voicemail.** It's recorded and transcribed, and you get a Slack alert if you turn that on.
- **New-lead alerts.** The first time a new lead (a phone that has never called or texted you, and isn't a saved contact or teammate) calls or texts a number, you get a text alert on your cell, and a Slack post if Slack is set up. On for every number by default; it goes to every admin's cell unless you list other phones. Repeat calls and texts from the same person don't alert again.
- **Auto-reply to new leads.** Per number, write a message and turn it on: each new lead gets it once, right after their first text, or when their first call ends without anyone picking up (missed, voicemail or the AI answered). Callers someone talked to don't get it. It shows in the shared inbox as sent by "Auto-reply". Nobody whose first text is STOP gets it, and neither does anyone on the do-not-call list. Set both under Admin → Phone numbers → Edit, or ask Claude (*"auto-reply to new leads on the High Risers number with …"*).
- **Tracking / forwarding numbers (like CallRail).** Set any number to *Forward to another phone*. Every call rings that phone (a cell, an office line), and the app still records it, transcribes both sides live, writes a Claude summary, and saves it in Calls under a tracking source such as "Google Ads" or "Yard sign". Options: the person answering hears where the call came from, they can be required to press 1 (so a cell's voicemail can't grab the call; missed calls go to Rise Dialer voicemail or the AI backup), and callers can hear "This call may be recorded" first.
- **Claude connector (MCP).** Add one link in Claude and you can say things like *"text Maria that the award is signed"*, *"have the AI call these 5 insureds about unsigned iink requests"*, *"what did the AI calls today say?"* or *"ring my cell and connect me to Jacob"*.

---

## Setup (about 30–45 minutes the first time)

### 1. Twilio
1. Sign up at twilio.com and **upgrade the account** (add a card). Trial accounts can only call verified numbers.
2. From the Twilio Console home page, copy your **Account SID** and **Auth Token**.
3. **Texting registration (required for SMS to US phones).** Go to Messaging → Regulatory Compliance → A2P 10DLC. Register your business (Brand) and one Campaign ("Customer care / account notifications"). Approval usually takes a few days. Calls work while you wait. Toll-free numbers use Toll-Free Verification instead.
4. You don't need to buy numbers in Twilio. You can buy them inside the app (Admin → Buy a number). To keep your JustCall numbers, port them to Twilio (Phone Numbers → Port & Host). They show up after you click **Sync from Twilio**.

### 2. Anthropic (Claude) API key
Create a key at console.anthropic.com (API Keys) and add a few dollars of credit.

### 3. Deploy on Railway
1. Put this folder in a **private GitHub repo** (or run `railway up` from the folder with the Railway CLI).
2. In Railway, create a **New Project → Deploy from GitHub repo**.
3. **Add a Volume** to the service and mount it at `/data`. Your database lives there, and without a volume a redeploy wipes it.
4. Go to **Settings → Networking → Generate Domain** to get your public URL.
5. Under **Variables**, add:

| Variable | Value |
|---|---|
| `TWILIO_ACCOUNT_SID` | from step 1 |
| `TWILIO_AUTH_TOKEN` | from step 1 |
| `ANTHROPIC_API_KEY` | from step 2 |
| `ADMIN_EMAIL` | your login email |
| `ADMIN_PASSWORD` | a strong password (only used to create the first login) |
| `ADMIN_NAME` | Joseph Dittman |
| `BUSINESS_NAME` | Rise Public Adjusting |
| `SLACK_WEBHOOK_URL` | *(optional)* a Slack incoming-webhook URL for AI call summaries and voicemails |

`PUBLIC_URL` and the data folder are detected automatically on Railway.

6. Deploy. On first start the app:
   - creates your admin login
   - creates the Twilio API key and "TwiML App" the browser phone needs
   - imports every number on your Twilio account and points its call and text webhooks at the app

### Cartesia voices (optional)
To have every AI agent hear and speak through Cartesia instead of ElevenLabs, add two Railway variables:
- `CARTESIA_API_KEY`: from play.cartesia.ai/keys
- `AI_VOICE_PROVIDER`: `cartesia` (set it back to `elevenlabs`, or delete it, to switch back)

Every agent then uses Paige (`86faee7e-bf54-4293-bd90-076138544609`). To give one agent a different Cartesia voice, put that voice's ID in the agent's voice field. Optional: `CARTESIA_SPEED` (0.6–1.5), `CARTESIA_VOLUME` (0.5–2), `CARTESIA_EMOTION` (e.g. `happy`) for overall delivery; agents can also write `<emotion value="excited"/>` before a sentence and `[laughter]` (stripped from the call log). `CARTESIA_VOICE_ID` (default voice), `CARTESIA_TTS_MODEL` (default `sonic-3.5`), `CARTESIA_STT_MODEL` (default `ink-2`).

How it works: instead of ConversationRelay, Twilio streams the raw call audio to the app (`/ai/stream`). The app sends it to Cartesia speech-to-text, passes each finished sentence to Claude, and plays Claude's reply back with Cartesia text-to-speech (`src/ai/cartesia-bridge.js`). Interruptions, keypad presses, transfers and hang-ups work the same way as with ElevenLabs.

### 4. First login
1. Open your Railway URL and log in.
2. **Admin → Phone numbers:** click Sync (or Buy a number), then click **Edit** on each number to choose who rings, or whether the AI answers.
3. **Admin → Team → Add teammate:** add each person who should log in with an email and a temporary password (they set their cell under **My settings**). To only track someone's calls, add just their name and cell and leave email blank.
4. **AI Agents:** two starter agents ("Receptionist" and "Follow-up caller") are already there. Edit their instructions. There's also a "Carrier status caller" template.
5. Allow microphone access when the browser asks. The phone panel should say **Browser phone ready**.

### 5. Connect it to Claude
**Admin → Connect to Claude:** copy the link. In Claude, go to **Settings → Connectors → Add custom connector** and paste it. Treat the link like a password. **New link** turns off the old one.

---

## How calls route

| Number setting | What happens |
|---|---|
| Ring everyone available | Rings every teammate set to *Available* in the browser and, with **Ring cell phones too** on, on their cells, for 30 seconds. Then it goes to the AI backup or voicemail. |
| Ring one person | Same, but only rings the assigned person. |
| AI agent answers | The AI picks up every call. It can transfer to the team or to a set number. |
| Forward to another phone | Rings an outside phone for 30 seconds, showing the real caller's number. The call is recorded, transcribed (both sides, live), summarized and logged with its tracking source. If nobody answers, it goes to the AI backup or voicemail. |

**Setting up a tracking number:** Admin → **Buy a number** (or Sync one you already have), then choose **Forward to another phone**, enter the phone to ring and a tracking source. To watch one teammate's calls, pick them under **Forward calls to**. Their current cell rings and every call is logged under their name. Use a different number for each ad, website, sign or teammate you want to measure, and filter Calls by **Tracked / forwarded**. You can also ask Claude: *"make 254-555-0150 forward to my cell and label it Google Ads"*.

Click your status in the bottom-left corner to switch between Available and Away. Away skips you on team calls.

## Approximate costs (US, at Twilio's published rates)
- Phone number: about $1.15/month (local) or $2.15/month (toll-free)
- Human calls: about $0.014/min outbound and $0.0085/min inbound, plus about $0.004/min for the browser leg. Recording is $0.0025/min.
- AI calls: ConversationRelay is $0.07/min, which includes speech-to-text and the ElevenLabs voice. Add the phone minute and roughly $0.005–0.01/min for Claude Haiku, for about **$0.09–0.10 per AI minute** all in. With Cartesia voices you skip ConversationRelay's $0.07/min and pay Cartesia's speech-to-text and text-to-speech instead (check cartesia.ai/pricing) plus a Twilio Media Stream ($0.004/min).
- Calls that ring cells or forward: each cell leg that rings is an outbound minute (about $0.014/min); only the one that answers runs long
- Live transcription now runs on every call a person takes. Check Twilio's current Voice pricing page for the real-time transcription rate; it's billed per minute
- Texts: about $0.0083 per segment plus carrier fees
- Railway: about $5–20/month

## Local testing
```
npm install
npm test        # 185 end-to-end checks with a fake Twilio + fake Claude
npm run demo    # dashboard with sample data at http://localhost:3333 (joseph@demo.com / password123)
```

## Files
- `src/routes/twilio.js`: call and text webhooks (routing, voicemail, transfers)
- `src/ai/agent.js`: the AI voice agent (prompt, tools, interruptions, summaries)
- `src/leads.js`: new-lead alerts and auto-reply texts
- `src/mcp.js`: the Claude connector tools
- `src/routes/api.js`: the dashboard API
- `public/`: the dashboard

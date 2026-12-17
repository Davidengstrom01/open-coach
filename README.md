# open-coach

**A personal AI coach you text like a friend: it plans your training, logs your food and reads your
Garmin data. It runs on your own server.**

You chat with the coach in one continuous conversation. It keeps track of everything with its tools,
checks in every morning and evening, and adapts the plan to how you actually slept and trained.
Dashboards above the chat show your progress.

**[→ Installation guide](docs/INSTALL.md)**

## What it does

- **Everything goes through the chat.** You tell the coach; it logs, plans and sets targets. The
  dashboards only show; Settings is the only place you fill things in yourself.
- **One chat, like texting your coach.** Tell it what you ate or how a session went; it logs it and
  shows a receipt with Undo. Configure it by asking: "move my evening check-in to 21:30".
- **Any sport.** Running, swimming, strength, swimrun, cycling: goals, plans and tests are yours to set.
- **Plans that adapt.** It writes your week, moves or swaps sessions after a bad night, and follows
  your build, deload and retest rules.
- **Morning plan, evening follow-up and a weekly review.** Scheduled check-ins in the chat (and as phone
  notifications if you want). On Sunday evening the coach reviews the week against the plan and last
  week, then makes sure next week fits.
- **Seasons and long-term goals.** Tell it about a race, match, meet or test day and it plans the season
  backwards from it: phases like base, build, peak, taper and recovery, adapted to your sport. Multi-year
  ambitions are kept as long-term goals.
- **Garmin sync.** Sleep, HRV, resting heart rate, Body Battery, readiness and workouts arrive on their
  own. Structured workouts go to your watch when you tap **Send to watch**.
- **Food logging that's actually accurate.**
  - **Meal photos:** snap a meal or a nutrition label and the coach logs it.
  - **Food lookup:** calories and macros come from [Livsmedelsverket's](https://www.livsmedelsverket.se/en/about-us/open-data/food-composition-data/)
    food database (about 2,600 foods), downloaded to your server so lookups stay private.
- **Exercise library.** Every exercise the coach recommends, and everything you log, with how-to cues,
  a current target (sets, reps, weight, rest) and your history. When every set reaches the target,
  the weight goes up by itself, with a receipt and Undo; the coach plans and sends watch workouts
  from the same targets.
- **Route maps.** Outdoor workouts from Garmin open on an OpenStreetMap map in the training log, with
  per-km splits on moving time, climb, and elevation and heart rate along the route. The start and
  end of every route are hidden (200 m by default), so a screenshot never shows where you live.
- **Friends.** Add friends among the people on your server and choose what they see: goals and
  progress, events, a training summary. Ask your coach for a joint workout and it builds one session
  for you both, each with your own weights and paces from your goals; it lands in both plans when
  your friend joins. Chat, health and food are never shared.
- **Calendar sync.** Planned sessions, events and season phases in your phone's calendar through a
  private subscription link, updated as the plan changes.
- **Goals dashboard.** Goals can be tied to a race and broken into sub-goals ("Ötillö Utö under 2 h"
  needs a 400 m swim under 6:00, a 10 km run under 45:00, 6 h a week), with "what it takes" at a
  glance. Every measurable goal (a test time, body weight, an estimated 1RM or weekly
  volume) gets a progress card: start, now, target, how far along you are against the pace needed
  to reach it by the deadline, and a chart with the target line. Races, competitions and other
  events you tell the coach about show with their countdowns; the season plan sits alongside.
- **Dashboards.** Training (week, load, weekly review), Strength (estimated 1RM, volume), Diet
  (today against targets, 14-day trends) and Health (sleep, HRV against your normal range, weight).
- **Your choice of AI.** Claude, Gemini (free tier), ChatGPT, or a local model with Ollama.

## Private by design

- **Your server, your data.** Everything is stored in Postgres on your own machine. Reach it privately
  over Tailscale, or on your own domain.
- **One server for you and the people you invite.** No emails or passwords: phones pair by scanning
  a QR code. Anyone on the server can invite the next person with a one-time QR code; everyone gets
  their own coach, chat and data, and nobody can see anyone else's. They use the owner's AI unless
  they connect their own. The owner can remove people.
- **Secrets stay encrypted.** AI keys and Garmin sign-ins are entered in the app and stored encrypted.
  The only data that leaves your server is what you send to the AI you chose, and your Garmin sync.

## Quick start

On Linux with Docker, or macOS with Docker Desktop installed and running:

```sh
git clone https://github.com/Davidengstrom01/open-coach.git && cd open-coach
./scripts/install.sh
```

Then scan the QR code with your phone. The [installation guide](docs/INSTALL.md) covers Tailscale,
pairing, choosing an AI, Garmin, notifications, updating and troubleshooting.

## How it's built

| Part | What it is |
|---|---|
| `apps/web` | The phone app: a React PWA (Vite), installable from the browser |
| `apps/api` | Fastify API: the coach's tool loop, context builder, scheduler, push notifications |
| `apps/garmin` | A small internal Python service for Garmin sync and workouts |
| `packages/db` | Postgres schema and migrations (Drizzle) |
| `docker-compose.yml` | Postgres, API, Garmin service and Caddy (HTTPS) |

The coach's context is rebuilt for every message: its rules, your profile, goals, saved facts, today's
data, the last 7 days and recent chat. Each message costs about the same however long the chat gets.

## Development

Requires Node 22+, pnpm and [gitleaks](https://github.com/gitleaks/gitleaks) (the pre-commit hook
refuses commits without it).

```sh
pnpm install
docker compose up -d db
pnpm dev
```

Tests: `pnpm --filter @open-coach/api test` (set `TEST_DATABASE_URL` to a database whose name
contains "test"; it is wiped on each run).

`.env` and key files are git-ignored. Never commit real health data; test fixtures are made up.

## License

[MIT](LICENSE)

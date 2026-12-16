# open-coach

A self-hosted, open-source AI training assistant for any sport. Set a goal in a chat with the coach;
the app plans training, logs diet and pulls Garmin health data to show progress.

- Runs on your own server (home server, Raspberry Pi 5, NAS or VPS) with Docker Compose.
- Works with Claude, OpenAI or a local OpenAI-compatible model.
- Installs on your phone as a PWA. One server per person, paired with one phone.

> Garmin sync uses an unofficial personal login and can break when Garmin changes its site.

## Quick start

On any Linux machine with Docker:

```sh
git clone https://github.com/Davidengstrom01/open-coach.git && cd open-coach
./scripts/install.sh
```

The installer checks requirements (and says how to install what's missing), creates `.env` with
fresh secrets, finds free ports, sets up Tailscale HTTPS if Tailscale is installed, starts the app and
prints the QR code for your phone. Run it again any time: it keeps your settings and data.
Options: `--domain coach.example.com` for a public domain, `--no-tailscale` for local only, `--yes` for no questions.

`./scripts/test-install.sh` tests the installer end to end on this machine in a throwaway copy
(separate Docker project, free ports) and removes it afterwards.

One server, one person, one phone. On first start the server prints a QR code
(`docker compose logs api`). Scan it with your phone, enter your name, and the phone is paired.
There are no emails or passwords.

- **New phone, or signed out:** run `docker compose exec api node dist/cli.js pair` on the server and
  scan the new code (15 minutes, works once). The previous phone is signed out.
- The phone stays signed in while you use it; after 14 days without use it needs a new code.
- Having access to the server is what proves it's yours. Keep your phone's screen lock on.

### Connecting an AI

Right after pairing, the app asks which AI the coach should use. The key is checked, then stored
encrypted on the server; the phone only ever sees its last 4 characters. Change it any time on the home screen.

- **Claude** (recommended): defaults to the small, low-cost Claude Haiku 5.5; bigger models are in the list.
- **Gemini**: a Google AI Studio key (aistudio.google.com → Get API key). The free tier works without
  paying, within daily limits; on the free tier Google may use your messages to improve its products.
  Defaults to the newest stable Flash model.
- **ChatGPT**: an OpenAI API key.
- **Ollama on this server**: `./scripts/install.sh --with-ollama` (optionally `--ollama-model <name>`,
  default `qwen3:8b`, about 5 GB). Ollama runs on the machine itself, not in Docker, so it can use an
  NVIDIA GPU. It runs as your user service (`systemctl --user status ollama`) and listens only on
  Docker's bridge address `172.17.0.1:11434`, so the app can reach it and the LAN can't. With ufw on,
  allow Docker through once: `sudo ufw allow from 172.16.0.0/12 to 172.17.0.1 port 11434 proto tcp`.
  To chat with it in a terminal: `OLLAMA_HOST=172.17.0.1:11434 ollama run qwen3:8b`.
  The service raises Ollama's context to 12k tokens (the coach's prompt is 4-8k; Ollama's default cuts
  it in half) and the app turns off the model's slow "thinking" mode. Expect replies in 10-40 seconds
  on a small GPU.
- **Other local model**: any OpenAI-compatible server address.

### Garmin

Settings (gear) → Garmin → Connect: sign in with your Garmin Connect email and password (and the
code Garmin sends, if two-step login is on). The password goes to Garmin once and is never stored;
the server keeps Garmin's login token, encrypted. From then on sleep, HRV, resting HR, Body Battery,
stress, readiness, weight and workouts sync every 30 minutes (05:00–midnight) and right before the
morning plan. Workouts you already logged by hand are matched rather than duplicated, and a planned
session is marked done when its workout arrives.

**Workouts to the watch:** the coach can turn a planned session into a structured Garmin workout
(intervals with pace or heart-rate targets, swim sets, strength exercises with sets, reps and weight).
Nothing is sent until you tap **Send to watch** (in the chat or on the Training dashboard); it is then
scheduled in your Garmin calendar on that day and syncs to the watch. Exercise names are matched to
Garmin's catalogue, and any substitution (e.g. "copenhagen plank → Side Plank") is shown.

Garmin has no official API for personal use. The sync runs in a small internal Python service
(`apps/garmin`, the unofficial [garminconnect](https://github.com/cyberjunky/python-garminconnect)
library) that only the app can reach. It can stop working when Garmin changes its sign-in; updating
the library usually fixes it.

### Food lookup

The server downloads [Livsmedelsverket's food composition database](https://www.livsmedelsverket.se/en/about-us/open-data/food-composition-data/)
(about 2,600 foods, mostly Swedish) on first start and refreshes it monthly. The coach looks foods up before logging a meal,
so calories and macros come from real values per 100 g times your portion; receipts name the source
(Livsmedelsverket, from label, or estimate). The Diet dashboard has a search box too. Lookups run on your
server: what you eat is never sent anywhere. Set `FOOD_LOOKUP=off` in `.env` to skip the download.

### Meal photos

Tap the camera button in the chat, take or pick a photo (a meal, a package or a nutrition label), add
a note if you like ("drank the whole bottle") and send. The coach names what it sees, the portion it
assumes, and logs calories and macros as an estimate (exact numbers from a label). Photos are shrunk on
the phone (max 1280 px) and kept on your server; only the photo you just sent goes to the AI. Works
with Claude, Gemini and ChatGPT, and with local vision models (e.g. `qwen2.5vl`, `gemma3`); text-only
local models say they can't see photos.

### Check-ins and notifications

The server runs the coach's schedule itself: the morning plan and evening follow-up at the times
you set (ask the coach, e.g. "move my evening check-in to 21:30"), any reminders you ask for, and a
short diary entry for each day, written after 03:00. Check-ins land in the chat; to also get them
as notifications, open Settings (gear) → Notifications → Turn on. On iPhone this works once the app
is on the home screen (iOS 16.4+).

### Reaching it from your phone (Tailscale)

The app is only reachable inside your tailnet; nothing is exposed to the internet.

1. In `.env`: `APP_DOMAIN=:80`, `BIND_ADDRESS=127.0.0.1`, `HTTP_PORT=8090` (Caddy serves plain HTTP on
   this machine only).
2. Turn on HTTPS certificates in the Tailscale admin console (DNS → HTTPS Certificates), then run
   `tailscale serve --bg --https=8443 http://127.0.0.1:8090`.
3. Set `APP_URL=https://<machine>.<tailnet>.ts.net:8443` and restart (`docker compose up -d`).
4. Install the Tailscale app on your phone and sign in to the same tailnet.

Prefer a public domain instead? Set `APP_DOMAIN=coach.example.com` and `BIND_ADDRESS=0.0.0.0`, point
DNS at the server, open ports 80/443, and Caddy gets the certificate.

Want your own? Clone the repo and run it on your own server: each install is fully separate.

## Development

Requires Node 22+, pnpm and [gitleaks](https://github.com/gitleaks/gitleaks) (the pre-commit hook refuses commits without it).

```sh
pnpm install
docker compose up -d db
pnpm dev
```

## Secrets

`.env` and key files are git-ignored. AI keys and Garmin sign-ins are entered in the app and stored
encrypted in the database. Never commit real health data; test fixtures are made up.

## License

MIT

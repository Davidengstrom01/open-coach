# Installing open-coach

open-coach runs on your own Linux server (home server, Raspberry Pi 5, NAS or VPS) or Mac with
Docker Desktop. You set it up and become its owner; you can invite others, each with their own
coach and data and one phone each.

- [1. Install](#1-install)
- [2. Reach it from your phone](#2-reach-it-from-your-phone)
- [3. Pair your phone](#3-pair-your-phone)
- [Invite other people](#invite-other-people)
- [4. Connect an AI](#4-connect-an-ai)
- [5. Connect Garmin (optional)](#5-connect-garmin-optional)
- [6. Turn on notifications](#6-turn-on-notifications)
- [7. Add the calendar (optional)](#7-add-the-calendar-optional)
- [Updating](#updating)
- [Logs and troubleshooting](#logs-and-troubleshooting)

## 1. Install

You need git, curl, openssl and Docker with Docker Compose.

- **Linux:** the installer tells you how to install missing tools with apt, dnf or pacman.
- **macOS:** install [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/),
  open it and wait until the Docker engine is running. The installer uses macOS's built-in `netstat`
  to find available ports. Automatic Ollama setup (`--with-ollama`) currently requires Linux.

```sh
git clone https://github.com/Davidengstrom01/open-coach.git && cd open-coach
./scripts/install.sh
```

The installer:

1. checks requirements;
2. creates `.env` with fresh secrets, readable only by you, and picks free ports;
3. asks how your phone should reach the server (see step 2);
4. builds and starts the app and waits until it answers;
5. prints a QR code to pair your phone.

Run it again any time: it keeps your settings, secrets and data.

| Option | What it does |
|---|---|
| `--domain coach.example.com` | Serve on a public domain with a Let's Encrypt certificate |
| `--no-tailscale` | Only reachable on this machine |
| `--with-ollama` | Also set up a local AI model with Ollama (see step 4) |
| `--ollama-model <name>` | Which Ollama model to download (default `qwen3:8b`) |
| `--http-port <n>` / `--https-port <n>` | Choose the ports instead of picking free ones |
| `--yes` | Don't ask questions; use the defaults |

On Linux, `./scripts/test-install.sh` checks the installer using a throwaway copy on free ports,
runs 16 checks and removes it again. Your running app isn't touched.

## 2. Reach it from your phone

**Tailscale (recommended, private).** If Tailscale is installed, the installer uses it by default.
The app is then only reachable inside your tailnet; nothing is exposed to the internet.

1. In the Tailscale admin console, turn on HTTPS certificates (DNS → HTTPS Certificates).
2. Run the installer. If `tailscale serve` needs sudo, it prints the exact command for you to run.
3. Install the Tailscale app on your phone and sign in to the same tailnet.

The app is then at `https://<machine>.<tailnet>.ts.net:8443`. Always use `https://`.

<details>
<summary>Setting up Tailscale by hand</summary>

1. In `.env`: `APP_DOMAIN=:80`, `BIND_ADDRESS=127.0.0.1`, `HTTP_PORT=8090` (Caddy serves plain HTTP on this machine only).
2. `tailscale serve --bg --https=8443 http://127.0.0.1:8090`
3. Set `APP_URL=https://<machine>.<tailnet>.ts.net:8443` and run `docker compose up -d`.
</details>

**Public domain.** Run `./scripts/install.sh --domain coach.example.com`, point the domain's DNS at the
server and open ports 80 and 443. Caddy gets the certificate.

## 3. Pair your phone

There are no accounts, emails or passwords. The phone that scans the server's code is yours.

1. Open the app's address on your phone.
2. Add it to the home screen:
   - **iPhone (Safari):** Share → Add to Home Screen.
   - **Android (Chrome):** ⋮ → Install app (or Add to Home screen).
3. Open the app from the home screen, then scan the QR code the installer printed, or paste its code.
4. Enter your name.

On iPhone, pair inside the installed app, not in Safari: the home-screen app keeps its own sign-in.

**Need a new code?** (new phone, or signed out after 14 days without use)

```sh
docker compose exec api node dist/cli.js pair            # when you're the only user
docker compose exec api node dist/cli.js pair Anna       # for someone else on the server
docker compose exec api node dist/cli.js users           # who's on the server
```

The code works once, for 15 minutes. Pairing a new phone signs out that person's old phone. Having
access to the server is what proves who's who, so keep your phone's screen lock on.

### Invite other people

1. Add them to your Tailscale network (Tailscale admin console → Users → Invite, or share the
   machine), so their phone can reach the server.
2. In the app: gear → **People** → **Invite someone**. Let them scan the QR code with their phone's
   camera, or send them the link. It works once, for 24 hours.
3. They open the app from their home screen and enter their name. They use your AI by default,
   so they can start chatting right away; they can connect their own under gear → AI.

Anyone on the server can invite the next person. Everyone has their own coach, chat, goals, Garmin,
calendar and data; nobody sees anyone else's unless they become friends (gear → People → Add friend)
and share it (gear → Share with friends: goals, events, training summary, joint workouts; all off by
default). Sharing your AI means you pay for their messages;
your key is never shown to them. Switch it off under gear → AI ("Let people without their own AI use
mine"), and they'll be asked to connect their own. Under **People**, the owner can remove someone,
which deletes their account and all their data.

## 4. Connect an AI

Right after pairing, the app asks which AI the coach should use. It checks the connection before
saving. Keys are stored encrypted on the server, and the phone only ever sees the last 4 characters.
Change it any time: gear → AI → Change.

| Choice | What you need | Notes |
|---|---|---|
| **Claude** (recommended) | An API key from [console.anthropic.com](https://console.anthropic.com) | Defaults to Claude Haiku 5.5: fast, good with the coach's tools, a few cents a month |
| **Gemini** | A key from [aistudio.google.com](https://aistudio.google.com) → Get API key | Free tier within daily limits; on the free tier Google may use your messages to improve its products. The app tests which models answer and puts the fast ones first |
| **ChatGPT** | An OpenAI API key | |
| **Ollama on this server** | `./scripts/install.sh --with-ollama` | Free and fully local, but slower and weaker with tools (10–40 s replies on a small GPU) |
| **Other local model** | Any OpenAI-compatible server address | e.g. LM Studio or Ollama on another machine |

<details>
<summary>More about Ollama</summary>

Ollama runs on the machine itself, not in Docker, so it can use an NVIDIA GPU. It runs as your user
service (`systemctl --user status ollama`) and listens only on Docker's bridge address
`172.17.0.1:11434`, so the app can reach it and your LAN can't.

- With ufw on, let Docker through once:
  `sudo ufw allow from 172.16.0.0/12 to 172.17.0.1 port 11434 proto tcp`
- Chat with it in a terminal: `OLLAMA_HOST=172.17.0.1:11434 ollama run qwen3:8b`
- The service raises Ollama's context to 12k tokens (the coach's prompt is 4–8k), and the app turns
  off the model's slow "thinking" mode.
- Meal photos need a vision model, such as `qwen2.5vl` or `gemma3`.
</details>

## 5. Connect Garmin (optional)

Gear → Garmin → Connect, then sign in with your Garmin Connect email and password, plus the code
Garmin sends if two-step login is on. The password goes to Garmin once and is never stored; the server
keeps Garmin's login token, encrypted.

After that it syncs every 30 minutes (05:00–midnight) and right before the morning plan, starting with
the last 2 weeks of recovery and a month of workouts.

> Garmin has no official API for personal use. The sync uses the unofficial
> [garminconnect](https://github.com/cyberjunky/python-garminconnect) library and can break when
> Garmin changes its sign-in; updating usually fixes it.

## 6. Turn on notifications

Gear → Notifications → Turn on, then allow notifications, then Send a test. On iPhone this only works
in the app installed on the home screen (iOS 16.4+).

## 7. Add the calendar (optional)

Gear → Calendar → Turn on calendar → **Add to calendar**. Your phone's calendar subscribes to a private
link and shows planned sessions, events and the start of each season phase; it refreshes about every
hour. Anyone with the link can see your plan, so **New link** retires the old one.

The calendar app fetches the link itself, so it has to reach your server: with Tailscale, the phone's
own calendar works while Tailscale is on, but Google Calendar on the web can't reach it. On Android,
subscribe with an app such as [ICSx⁵](https://icsx5.bitfire.at/).

## Updating

```sh
cd open-coach
git pull
./scripts/install.sh
```

Your settings and data are kept. Database changes are applied automatically when the app starts.

## Logs and troubleshooting

Run these in the `open-coach` folder on the server:

```sh
docker compose ps                  # is everything running?
docker compose logs -f api         # the app (JSON, one line per request)
docker compose logs -f garmin      # Garmin sync
docker compose logs api | grep -E '"level":(40|50)'   # warnings and errors only
```

| Problem | Fix |
|---|---|
| The phone can't open the address | Tailscale must be on on the phone, and the address must start with `https://` |
| The coach doesn't answer | Check the AI under gear → AI. The chat says when a key is wrong, out of credits or the model is retired |
| Replies take very long | Local models are slow on small GPUs; a hosted model answers in seconds |
| `clear` says `unknown terminal type` over SSH | Your terminal's type is missing on the server: `infocmp -x $TERM \| ssh <server> -- tic -x -` |
| Signed out | Get a new code with `docker compose exec api node dist/cli.js pair <name>` |

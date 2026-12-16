# open-coach

A self-hosted, open-source AI training assistant for any sport. Set a goal in a chat with the coach;
the app plans training, logs diet and pulls Garmin health data to show progress.

- Runs on your own server (home server, Raspberry Pi 5, NAS or VPS) with Docker Compose.
- Works with Claude, OpenAI or a local OpenAI-compatible model.
- Installs on your phone as a PWA.

> Garmin sync uses an unofficial personal login and can break when Garmin changes its site.

## Quick start

```sh
cp .env.example .env   # fill in the values
docker compose up -d
```

On first start the server prints a QR code (`docker compose logs api`). Scan it with your phone,
enter your name, and that phone is the owner. There are no emails or passwords: devices sign in
with one-time QR codes.

- **Add a device:** on a signed-in device, open *Add a device* and scan its QR code (5 minutes, works once).
- **Invite someone:** the owner makes an invite QR or link (7 days, works once); they pick their name.
- **Lost every device:** run `docker compose exec api node dist/cli.js pair` on the server for a new code.
  Having access to the server is what makes you the owner.

Set `APP_URL` in `.env` to the address your phone uses (for example your Tailscale HTTPS name) so the
QR codes point there. Keep your phone's screen lock on: a signed-in phone is the key.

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

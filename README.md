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

Open `https://<APP_DOMAIN>`, create the owner account and add an AI provider key in settings.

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

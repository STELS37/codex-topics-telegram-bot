# Deployment

## Recommended layout

| Path | Purpose |
| --- | --- |
| `/opt/codex-topics-telegram-bot` | Code (git checkout) |
| `/opt/codex-topics-telegram-bot/data` | Runtime state — back this up |
| `/etc/codex-topics-telegram-bot.env` | Secrets, `chmod 0600` |
| `/srv/projects` | Directories the agent is allowed to modify |

## 1. System user

Do **not** run this as root. The agent executes shell commands.

```bash
sudo useradd --system --create-home --home-dir /var/lib/codex-bot --shell /bin/bash codex-bot
```

## 2. Code and dependencies

```bash
sudo git clone https://github.com/STELS37/codex-topics-telegram-bot.git \
     /opt/codex-topics-telegram-bot
cd /opt/codex-topics-telegram-bot
sudo npm ci --omit=dev
sudo mkdir -p data
sudo chown -R codex-bot:codex-bot /opt/codex-topics-telegram-bot
```

## 3. Codex CLI for the service user

The CLI keeps its login in the user's home directory, so log in **as that user**:

```bash
sudo -u codex-bot -H codex login
sudo -u codex-bot -H codex --version
```

Using an API key instead? Skip the login and set `CODEX_PREFERRED_AUTH_METHOD=apikey`
plus `CODEX_API_KEY` in the env file.

## 4. Configuration

```bash
sudo install -o root -g root -m 0600 \
     /opt/codex-topics-telegram-bot/.env.example \
     /etc/codex-topics-telegram-bot.env
sudo $EDITOR /etc/codex-topics-telegram-bot.env
```

Set at minimum `TELEGRAM_BOT_TOKEN`, `ALLOWED_USER_IDS`, `CODEX_WORKDIR`,
`DATA_DIR=/opt/codex-topics-telegram-bot/data`.

## 5. Service

```bash
sudo cp deploy/codex-topics-telegram-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now codex-topics-telegram-bot.service
sudo systemctl status codex-topics-telegram-bot
journalctl -u codex-topics-telegram-bot -f
```

## 6. Verify

1. `journalctl` shows the bot started and is polling.
2. In a forum topic: `/start` → help text.
3. `/where` → prints chat id, topic id, session id.
4. Ask something trivial → a live progress message appears and is edited in place.
5. `/status` → shows the topic idle again afterwards.

---

## Hardening

The shipped unit already applies `NoNewPrivileges`, `ProtectSystem=full`,
`ProtectHome=read-only`, `PrivateTmp` and kernel protections. Two rules matter most:

- **`ReadWritePaths` is your blast radius.** List only directories the agent must change.
- **Run it in a VM or container** if allow-listed operators are not fully trusted.

Optional resource limits:

```ini
[Service]
MemoryMax=8G
CPUQuota=400%
TasksMax=4096
```

## Optional: local Telegram Bot API server

Lifts the 20 MB attachment download limit.

```bash
docker run -d --name telegram-bot-api --restart unless-stopped \
  -p 127.0.0.1:8081:8081 \
  -e TELEGRAM_API_ID=<api_id> -e TELEGRAM_API_HASH=<api_hash> \
  -e TELEGRAM_LOCAL=1 \
  aiogram/telegram-bot-api:latest
```

```dotenv
TELEGRAM_API_BASE_URL=http://127.0.0.1:8081
TELEGRAM_LOCAL_MODE=1
TELEGRAM_DOWNLOAD_LIMIT_BYTES=0
```

Get `api_id` / `api_hash` from https://my.telegram.org.

## Backup and upgrade

Back up `DATA_DIR` and the env file — that is the entire state.

```bash
sudo systemctl stop codex-topics-telegram-bot
cd /opt/codex-topics-telegram-bot
sudo -u codex-bot git pull
sudo -u codex-bot npm ci --omit=dev
sudo -u codex-bot npm test
sudo systemctl start codex-topics-telegram-bot
```

## Housekeeping

Transcripts and downloads grow. Prune them periodically:

```bash
npm run cleanup:dry-run     # show what would be removed
npm run cleanup:apply       # remove it
```

A ready-made systemd timer pair lives in `systemd/`.

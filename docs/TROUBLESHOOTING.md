# Troubleshooting

Work top-down: first confirm the process is alive, then Telegram delivery, then the agent.

## 1. Is the bot running?

```bash
systemctl status codex-topics-telegram-bot
journalctl -u codex-topics-telegram-bot -n 100 --no-pager
```

Locally: `node bot.js` and watch stdout.

## 2. The bot does not react at all

| Check | How |
| --- | --- |
| Token valid | `curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe"` → `"ok":true` |
| Another instance is polling | Only one process may long-poll a token. `pgrep -af "node.*bot.js"` |
| Webhook left over | `curl -s ".../deleteWebhook"` — polling and webhook are mutually exclusive |
| Bot is in the group | It must be a member **and** administrator |

## 3. It answers commands but ignores normal messages

Privacy mode. In @BotFather: `/setprivacy` → your bot → **Disable**.
Then **remove and re-add** the bot to the group — the setting is applied on join.

## 4. It is silent in one specific topic

- Topic id is listed in `IGNORED_TOPIC_IDS` (`0` is the forum *General* topic).
- `/where` inside that topic prints the ids the bot actually sees.

## 5. "You are not allowed" / no reply for one user

`ALLOWED_USER_IDS` does not contain that numeric id. Note it is the **user** id, not the
`@username`. `/where` shows the chat id; @userinfobot shows a user id.

## 6. Agent errors

| Message | Meaning |
| --- | --- |
| `codex: not found` | `CODEX_BIN` wrong, or the CLI is not installed for the *service* user |
| `Not logged in` | `codex login` was done as another user; check `CODEX_HOME`/`HOME` in the unit |
| Auth loop with `chatgpt` | Set `CODEX_PREFERRED_AUTH_METHOD=apikey` and provide `CODEX_API_KEY` |
| Rate limit notices | Expected; the bot retries and rotates. Tune `MODEL_RATE_LIMIT_RETRY_MS` |
| Run ends with no answer | Raise `CODEX_FIRST_PROGRESS_TIMEOUT_MS` / `AGENT_STALL_TIMEOUT_MS` |

`/debug` inside the topic prints the last error and the runtime state for that topic.

## 7. Attachments

- Files above **20 MB** cannot be downloaded through the Telegram cloud API.
  Run a local Bot API server and set `TELEGRAM_API_BASE_URL` + `TELEGRAM_LOCAL_MODE=1`.
- Check the service user can write to `DATA_DIR/downloads`.

## 8. Answers are cut off

Telegram caps one message at 4096 characters; the bot splits longer answers.
`MAX_RESPONSE_CHARS` controls when it switches to a file attachment instead.

## 9. Session and context problems

| Symptom | Fix |
| --- | --- |
| Agent forgot the topic | `/resume`, or check `DATA_DIR` is writable and persistent |
| Context overflow errors | `/new` to start clean; lower `CODEX_RESUME_MAX_SESSION_BYTES` |
| Wrong project | Set `CODEX_WORKDIR`, or bind the topic to a directory |
| Queue is stuck | `/status`, then `/stop` and `/clearqueue` |

## 10. Still stuck

Open an issue with: `node --version`, how you run it (systemd/manual), the redacted
output of `/debug`, and the last ~50 journal lines **with tokens removed**.

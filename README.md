# Codex Topics Telegram Bot

**Turn a Telegram forum group into a multi-session AI coding workspace.**
Every forum topic becomes its own persistent [Codex CLI](https://github.com/openai/codex)
session — with its own conversation history, its own model, its own project directory
and its own queue.

[![CI](https://github.com/STELS37/codex-topics-telegram-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/STELS37/codex-topics-telegram-bot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

---

## Why this exists

Most Telegram AI bots are a single global chat. That breaks the moment you use an
AI agent for real work: you cannot run a refactor in one project while debugging
another, and one long-running task blocks everything.

This bot maps **one Telegram forum topic → one agent session**:

| Problem with a normal bot | What this bot does |
| --- | --- |
| One shared conversation | Independent session per topic (`chat_id:message_thread_id`) |
| Context lost on restart | Session ids persisted on disk, resumed automatically |
| Second message interrupts the first | Messages queue per topic and run in order |
| Progress spams the chat | One message is edited in place with live progress |
| One model for everything | Model, reasoning effort and provider are per topic/user |
| Long jobs die with the bot | Jobs run in detached units and survive a bot restart |

---

## Features

- **Topic-scoped sessions.** Identity is `chat_id:message_thread_id`. Each topic keeps
  its own Codex session id, its own settings, and its own long-term memory file.
- **Per-topic queue.** Messages sent while the agent is busy are queued and executed in
  order — nothing is dropped, nothing is interleaved.
- **Live progress in one message.** Tool calls, thinking and status stream into a single
  edited Telegram message instead of dozens of new ones.
- **Attachments.** Documents, photos, voice, audio and video are downloaded and handed to
  the agent as real local file paths.
- **Sending files back.** The agent can deliver generated reports, exports and archives
  straight into the topic.
- **Inline settings UI.** Language, answer length, model, reasoning effort, context mode,
  progress verbosity and access mode — all through inline buttons.
- **Multi-provider routing with failover.** Primary provider plus optional reserves; on
  rate limits or upstream errors the bot rotates keys/endpoints instead of failing.
- **Per-topic project binding.** A topic can be pinned to a directory so the agent always
  works in the right repository.
- **Long-term topic memory.** Durable per-topic notes that survive session resets and are
  re-injected as relevant slices.
- **Session forking.** `/fork` branches an existing topic session into a new one.
- **Access control.** Allow-lists for user ids and chat ids; the forum *General* topic can
  be kept silent.

---

## Requirements

| Component | Version / note |
| --- | --- |
| Node.js | **20 LTS or newer** |
| Codex CLI | `codex` on `PATH` ([install](https://github.com/openai/codex)) |
| Telegram | A **forum-enabled supergroup** ("Topics" turned on) |
| Model access | A ChatGPT account usable by Codex CLI, **or** an OpenAI-compatible API key |
| OS | Linux (systemd unit provided); macOS works for local runs |

Optional:

- **Claude Code CLI** (`claude`) — enables Anthropic models as an additional engine.
- **Local Telegram Bot API server** — lifts the 20 MB download limit for attachments.

---

## Quick start

```bash
# 1. Get the code
git clone https://github.com/STELS37/codex-topics-telegram-bot.git
cd codex-topics-telegram-bot
npm ci --omit=dev

# 2. Configure
cp .env.example .env
$EDITOR .env          # at minimum: TELEGRAM_BOT_TOKEN, ALLOWED_USER_IDS, CODEX_WORKDIR

# 3. Verify the build before running
npm run check && npm test

# 4. Run
node bot.js
```

### Telegram side, step by step

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Create a **supergroup** and enable **Topics** in group settings (this makes it a forum).
3. Add the bot to the group and promote it to **administrator** (it must read messages,
   send messages and manage topics).
4. In BotFather run `/setprivacy` → **Disable**, so the bot receives ordinary messages
   in topics and not just commands.
5. Get your numeric Telegram user id (for example via [@userinfobot](https://t.me/userinfobot))
   and put it into `ALLOWED_USER_IDS`.
6. Open any topic and send `/start`.

> **Security note.** Leaving `ALLOWED_USER_IDS` empty means *anyone* who can reach the
> group can execute an AI agent on your machine. Always fill the allow-list.

---

## Configuration

Configuration is environment variables. Locally use `.env`; in production use an
`EnvironmentFile` for systemd. Full reference: [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md).

### Minimum working set

```dotenv
# --- Telegram ---
TELEGRAM_BOT_TOKEN=123456:AA...            # from BotFather
ALLOWED_USER_IDS=1000000001                # comma-separated numeric user ids
ALLOWED_CHAT_IDS=-1001234567890            # comma-separated group ids (optional)
IGNORED_TOPIC_IDS=0                        # 0 = keep the forum "General" topic silent

# --- Agent ---
CODEX_BIN=/usr/bin/codex                   # path to the Codex CLI
CODEX_WORKDIR=/srv/projects                # default working directory for the agent
CODEX_MODEL=gpt-5.1-codex
CODEX_REASONING_EFFORT=high                # low | medium | high | xhigh
CODEX_APPROVAL_POLICY=never                # see the warning below
CODEX_PREFERRED_AUTH_METHOD=chatgpt        # chatgpt | apikey

# --- Storage & UX ---
DATA_DIR=./data
MAX_RESPONSE_CHARS=12000
STATUS_INTERVAL_MS=45000
```

> **⚠ `CODEX_APPROVAL_POLICY=never` gives the agent unattended shell access** inside
> `CODEX_WORKDIR`. That is the point of this bot, but it means you must treat the host as
> something the agent can change. Run it in a container, a VM or a dedicated user account
> unless you fully trust every allow-listed operator. Start with `untrusted` or
> `on-request` if you are unsure.

### Optional providers

The default and fully supported path is the **official Codex CLI** with your own ChatGPT
account or OpenAI-compatible key. The routing engine can additionally use extra
OpenAI-/Anthropic-compatible gateways as reserves — every one of them is **off unless you
supply a base URL and a key of your own**. See
[`docs/PROVIDERS.md`](docs/PROVIDERS.md).

---

## Commands

| Command | What it does |
| --- | --- |
| `/start`, `/help` | Show help |
| `/menu`, `/panel` | Main inline menu / reply keyboard |
| `/settings` | Language, length, model, reasoning, context, progress, access |
| `/where` | Current chat id, topic id and session id |
| `/topicname` | Show or set the topic title used in listings |
| `/sessions` | List known topic sessions |
| `/status` | Is this topic running, and how many messages are queued |
| `/queue`, `/clearqueue` | Inspect or clear this topic's queue |
| `/new`, `/reset` | Reset the session and clear the queue |
| `/resume`, `/prev` | Restore the previous session for this topic |
| `/fork`, `/branch` | Branch another topic's session into this one |
| `/stop` | Stop the current run and clear the queue |
| `/model` | Show or set the model (`/model gpt-5.1-codex`) |
| `/reasoning` | Show or set reasoning effort (`/reasoning high`) |
| `/limits`, `/usage` | Rate-limit and usage state |
| `/keys`, `/pool` | Key-pool health (when extra providers are configured) |
| `/debug` | Last error and runtime diagnostics for this topic |
| `/state` | Runtime snapshot of the dispatcher |

---

## Deployment (systemd)

```bash
sudo useradd --system --create-home --home-dir /var/lib/codex-bot codex-bot
sudo git clone https://github.com/STELS37/codex-topics-telegram-bot.git \
     /opt/codex-topics-telegram-bot
cd /opt/codex-topics-telegram-bot && sudo npm ci --omit=dev

sudo install -m 0600 .env.example /etc/codex-topics-telegram-bot.env
sudo $EDITOR /etc/codex-topics-telegram-bot.env

sudo cp deploy/codex-topics-telegram-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now codex-topics-telegram-bot.service
journalctl -u codex-topics-telegram-bot -f
```

Details, hardening options and the optional maintenance timers:
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

---

## Data, privacy and what lives on disk

Everything runtime lives under `DATA_DIR` and is **git-ignored by design**:

| Path | Contents |
| --- | --- |
| `data/sessions*.json` | Topic → Codex session id mapping |
| `data/topic-memory/` | Long-term per-topic notes |
| `data/context/` | Prompts, transcripts and run artefacts |
| `data/downloads/` | Files received from Telegram |

The bot sends your messages to whichever model provider you configure. It stores
conversation material locally in plain files. **Do not point it at a group with people who
should not see each other's work, and do not commit `DATA_DIR`.**

---

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Bot ignores normal messages | Privacy mode is on — BotFather `/setprivacy` → Disable |
| Bot silent in one topic | That topic id is in `IGNORED_TOPIC_IDS` (`0` = General) |
| "not allowed" replies | Your user id is missing from `ALLOWED_USER_IDS` |
| `codex: not found` | Wrong `CODEX_BIN`, or Codex CLI is not installed for the service user |
| Attachments over 20 MB fail | Telegram cloud API limit — run a local Bot API server |
| Answers get truncated | Raise `MAX_RESPONSE_CHARS` (Telegram still caps a message at 4096 chars, the bot splits) |
| Agent edits the wrong project | Set `CODEX_WORKDIR`, or bind the topic to a directory |

More: [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md).

---

## Development

```bash
npm run check     # syntax check
npm test          # unit tests (node:test)
```

Architecture notes, invariants and the rules the test-suite enforces are in
[`AGENTS.md`](AGENTS.md) — read it before changing routing or session lifecycle.
Contributions: [`CONTRIBUTING.md`](CONTRIBUTING.md).
Vulnerability reports: [`SECURITY.md`](SECURITY.md).

---

## Русское описание

**Что это.** Телеграм-бот, который превращает форум-группу в рабочее место для ИИ-агента:
каждая тема форума — отдельная, независимая сессия Codex CLI со своей историей, своей
моделью и своей очередью сообщений.

**Зачем.** Обычный бот — это один общий чат: нельзя одновременно вести рефакторинг в одном
проекте и разбирать баг в другом, а длинная задача блокирует всё остальное. Здесь каждая
тема живёт сама по себе.

**Что нужно:** Node.js 20+, установленный `codex`, форум-супергруппа в Telegram и доступ к
модели (аккаунт ChatGPT либо ключ совместимого API).

**Быстрый старт:**

```bash
git clone https://github.com/STELS37/codex-topics-telegram-bot.git
cd codex-topics-telegram-bot && npm ci --omit=dev
cp .env.example .env      # впишите TELEGRAM_BOT_TOKEN, ALLOWED_USER_IDS, CODEX_WORKDIR
npm run check && npm test
node bot.js
```

**Обязательно:** включите «Темы» в супергруппе, сделайте бота администратором, отключите
privacy-режим в BotFather и заполните `ALLOWED_USER_IDS` — иначе запускать агента на вашем
сервере сможет любой участник группы.

Подробные руководства на русском: [`docs/ru/`](docs/ru/).

---

## License

[MIT](LICENSE)

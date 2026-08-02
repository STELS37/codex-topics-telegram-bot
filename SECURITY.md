# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.
Use GitHub's private reporting: **Security → Report a vulnerability** on this
repository. Include reproduction steps and the impact you observed.
Expect a first response within 7 days.

## Threat model you are accepting when you run this bot

This project deliberately gives an AI agent a shell on the machine it runs on.
That is the feature. It also means:

1. **Anyone in `ALLOWED_USER_IDS` can run arbitrary code on the host.**
   The allow-list *is* your authentication layer. An empty allow-list combined
   with an open group is equivalent to handing out a root shell.
2. **`CODEX_APPROVAL_POLICY=never` disables human approval of commands.**
   Convenient, and the reason the bot works unattended — but it removes the last
   guard rail. Use `untrusted` or `on-request` if the operators are not fully trusted.
3. **Prompt injection is a real path to code execution.** If the agent reads an
   untrusted file, web page or repository, that content can try to instruct it.
   Do not point the bot at untrusted material while it has write access to
   anything you care about.
4. **Conversation data is stored in clear text** under `DATA_DIR`, and is sent to
   whichever model provider you configure.

## Hardening checklist

- [ ] `ALLOWED_USER_IDS` is filled with specific numeric ids.
- [ ] `ALLOWED_CHAT_IDS` is restricted to your own group.
- [ ] The bot runs as a **dedicated non-root user**, not as root.
- [ ] `CODEX_WORKDIR` points at a directory you are willing to lose.
- [ ] The host is a container, VM or otherwise disposable.
- [ ] The env file is `chmod 0600` and owned by the service user.
- [ ] `DATA_DIR` is excluded from backups that leave your control, or encrypted.
- [ ] systemd hardening from `docs/DEPLOYMENT.md` is applied.
- [ ] Secrets are never committed — CI runs a credential scan on every push.

## Supported versions

Security fixes land on `main`. There is no long-term support branch.

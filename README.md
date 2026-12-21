# trelis-build

Local open-source runner for [Build with Voice](https://build.trelis.com) by Trelis.

Connects your local Claude Code, OpenAI Codex, and Google Antigravity CLI sessions to `build.trelis.com` over an outbound WebSocket. No SSH keys, no inbound ports, and your provider logins stay on your machine.

## Quick start

Run in any git repo or parent folder containing git repos:

```bash
npx trelis-build
```

It will print a 6-character pairing code and a QR code. Enter the code at [build.trelis.com](https://build.trelis.com) (or scan the QR code on your phone). Your private runner token is saved in `~/.config/trelis-build/token`, so future runs reconnect automatically.

## Security and privacy

- **Outbound only:** connects over TLS (`wss://build.trelis.com/ws/runner`) with no open ports or SSH keys.
- **Subscription billing firewall:** strips `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, and `GOOGLE_API_KEY` before spawning coding CLIs so your local subscription is used instead of pay-as-you-go API keys.
- **Local transcripts:** reads local Claude, Codex, and Antigravity transcripts on demand without uploading raw logs to a database.

## Run in the background (no open terminal needed)

Once paired, install it as a lightweight background service (macOS LaunchAgent / Linux systemd user service) from your projects folder:

```bash
npx trelis-build install
```

Check status, view logs, or remove it anytime:

```bash
npx trelis-build status
npx trelis-build logs
npx trelis-build uninstall
```

## Commands and options

```bash
npx trelis-build                              # Foreground mode: print QR + pairing code
npx trelis-build install                      # Run automatically in the background on login
npx trelis-build --repo /path/to/repo         # Expose specific repo(s) (repeatable)
npx trelis-build --workspace /path/to/folder  # Auto-discover git repos (up to 2 levels deep)
npx trelis-build --machine macbook            # Override machine display name
npx trelis-build usage                        # Print local provider login and quota status
npx trelis-build threads                      # List discovered and active local threads
```

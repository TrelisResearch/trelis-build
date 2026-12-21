# trelis-build

Local open-source runner for [Build with Voice](https://build.trelis.com) by Trelis.

Connects your local Claude Code, OpenAI Codex, and Google Antigravity CLI sessions to `build.trelis.com` over an outbound WebSocket. No SSH keys, no inbound ports, and your provider logins stay on your machine. Zero data retention. Trelis does not store audio or transcripts.

## Quick start

Run in any git repo or parent folder containing git repos:

```bash
npx trelis-build
```

It starts in the background, connects to `build.trelis.com`, and prints a 6-character pairing code and QR code. You can close your terminal right after pairing. Your private runner token is saved in `~/.config/trelis-build/token`.

## Managing the background runner

```bash
npx trelis-build status       # Check whether the background runner is active
npx trelis-build logs         # Show recent runner logs
npx trelis-build stop         # Stop the background runner
npx trelis-build install      # Also auto-start on login (macOS LaunchAgent / Linux systemd)
npx trelis-build uninstall    # Remove the login auto-start service
```

## Options and commands

```bash
npx trelis-build --foreground                 # Keep running in the foreground
npx trelis-build --repo /path/to/repo         # Expose specific repo(s) (repeatable)
npx trelis-build --workspace /path/to/folder  # Auto-discover git repos (up to 2 levels deep)
npx trelis-build --machine macbook            # Override machine display name
npx trelis-build usage                        # Print local provider login and quota status
npx trelis-build threads                      # List discovered and active local threads
```

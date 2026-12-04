# paseo-cache-plugin

A Paseo plugin that shows each Claude, Codex, and Antigravity agent's prompt cache in its composer: session hit rate, cached, input and output tokens, and for Claude the cache TTL (5m or 1h) with the time left.

## How it works

The daemon side reads each agent's own transcript on the daemon host and sends only token counts and timestamps to the app. Transcript contents never leave the host.

| Provider | Transcript | TTL |
| - | - | - |
| Claude | `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`) | from the latest cache write, counted from the last main-thread reply |
| Codex | `$CODEX_HOME/sessions` (default `~/.codex/sessions`) | not shown |
| Antigravity (`agy`) | `$ANTIGRAVITY_HOME/brain` (default `~/.gemini/antigravity-cli/brain`) | not shown |

Input includes cached tokens, so hit rate is cached divided by input.

## Requirements

- Paseo `>=0.18.2`.
- The plugin lists agents from the daemon's agent records in `$PASEO_HOME/agents` (default `~/.paseo/agents`). That format is internal to Paseo, so a Paseo update may stop the pills from showing until the plugin is updated.

## Development

```sh
npm install
npm test
npm run typecheck
```

## License

MIT

# paseo-cache-plugin

A Paseo plugin that shows an agent's prompt cache in its composer, for Claude, Codex, Antigravity, OpenCode, and the 18 other harnesses listed below: session hit rate, cached, input and output tokens, and for Claude the cache TTL (5m or 1h) with the time left.

## How it works

The daemon side reads each agent's own transcript on the daemon host and sends only token counts and timestamps to the app. Transcript contents never leave the host.

| Provider | Transcript | TTL |
| - | - | - |
| Claude | `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`) | from the latest cache write, counted from the last main-thread reply |
| Codex | `$CODEX_HOME/sessions` (default `~/.codex/sessions`) | not shown |
| Antigravity (`agy`) | `$ANTIGRAVITY_HOME/brain` (default `~/.gemini/antigravity-cli/brain`) | not shown |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode/opencode.db`, or `$OPENCODE_DB`), read-only | not shown |

Input includes cached tokens, so hit rate is cached divided by input. OpenCode stores session totals in SQLite instead of a transcript, and reading them needs a daemon running on Node 22.5 or later.

### More harnesses

These show the same pill without a TTL. The plugin finds the session by the id Paseo holds for the agent. Paths are defaults under the home directory; the variable in brackets moves them. The variable is read from the daemon's environment, not the agent's.

| Harness | Paseo provider | Session store |
| - | - | - |
| omp | `omp` | the session file Paseo recorded, else `~/.omp/agent/sessions/*/*_<id>.jsonl` |
| Pi | `pi` | the session file Paseo recorded, else `~/.pi/agent/sessions/*/*_<id>.jsonl` |
| GitHub Copilot | `copilot` | `~/.copilot/session-state/<id>/events.jsonl` [`COPILOT_HOME`] |
| Muse Code | `muse` | `~/.local/share/muse/sessions/**/<id>/session.jsonl` [`XDG_DATA_HOME`] |
| Cline | `cline` | `~/.cline/data/sessions/<id>/<id>.messages.json` [`CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR`] |
| Devin CLI | `devin` | `~/.local/share/devin/cli/sessions/<id>/log.jsonl` [`XDG_DATA_HOME`] |
| Factory Droid | `factory-droid` | `~/.factory/sessions/**/<id>.settings.json`, else under `~/.factory/projects` |
| fx | `fx` | `~/.fx/sessions/v2/<id>/log.jsonl`, else `~/.fx/sessions/<id>/usage-v2.json` [`FX_HOME`] |
| Gajae Code | `gjc` | `~/.gjc/agent/sessions/*/*_<id>.jsonl` [`GJC_CODING_AGENT_DIR`] |
| Gemini CLI | `gemini` | `~/.gemini/tmp/*/chats/session-*-<first 8 of id>.jsonl` [`GEMINI_CLI_HOME`] |
| goose | `goose` | `~/.local/share/goose/sessions/sessions.db` [`XDG_DATA_HOME`, `GOOSE_PATH_ROOT`] (SQLite) |
| Hermes | `hermes` | `~/.hermes/state.db` [`HERMES_HOME`] (SQLite) |
| Junie | `junie` | `~/.junie/sessions/<id>/events.jsonl` |
| Kilo | `kilo` | `~/.local/share/kilo/kilo.db` [`XDG_DATA_HOME`, `KILO_DB`] (SQLite) |
| MiniMax Code | `minimax-code` | `~/.minimax/v2/sqlite/runtime-state.sqlite` [`MINIMAX_DATA_DIR`] (SQLite) |
| Mistral Vibe | `mistral-vibe` | `~/.vibe/logs/session/unified/<id>/` [`VIBE_HOME`] |
| Qoder CLI | `qoder` | `~/.qoder/projects/*/<id>.jsonl` [`QODER_CONFIG_DIR`] |
| Qwen Code | `qwen-code` | `~/.qwen/projects/*/chats/<id>.jsonl` [`QWEN_RUNTIME_DIR`, `QWEN_HOME`] |

- Only omp was checked against real sessions. The other 17 follow [tokscale](https://github.com/junhoyeo/tokscale)'s parsers and each harness's public source.
- The SQLite stores need Node 22.5 or later, like OpenCode.
- Qoder records zeros for its managed models, so its pill shows only with a custom model or `QODER_EXPOSE_TOKEN_USAGE=1`.
- No pill shows when the harness keeps no record under the id Paseo holds.

## Requirements

- Paseo `>=0.18.2`.
- The plugin lists agents through Paseo's plugin API (`paseo.agents.list()`). The transcript formats belong to each provider, so a provider update may stop the pills from showing until the plugin is updated.

## Development

```sh
npm install
npm test
npm run typecheck
```

## License

MIT

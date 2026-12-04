Shows each Claude, Codex, and Antigravity agent's prompt cache in its composer: session hit rate, cached, input and output tokens, and for Claude the cache TTL (5m or 1h) with the time left.

It reads the agent's own transcript on the daemon host (`~/.claude/projects`, `~/.codex/sessions`, or `~/.gemini/antigravity-cli/brain`) and sends only token counts and timestamps to the app. Input includes cached tokens, so hit rate is cached divided by input. Claude's time left counts from the last main-thread reply, and the TTL kind comes from the latest cache write. Codex and Antigravity have no TTL shown.

The plugin lists agents by reading Paseo's internal agent records under `$PASEO_HOME/agents` (default `~/.paseo/agents`), so a Paseo update may hide the pills until the plugin is updated.

This is a community plugin and is not affiliated with or endorsed by the Paseo project.

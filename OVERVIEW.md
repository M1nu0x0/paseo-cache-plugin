Shows an agent's prompt cache in its composer, for Claude, Codex, Antigravity, OpenCode, omp, Pi, GitHub Copilot, Muse Code, Cline, Devin CLI, Factory Droid, fx, Gajae Code, Gemini CLI, goose, Hermes, Junie, Kilo, MiniMax Code, Mistral Vibe, Qoder CLI, and Qwen Code: session hit rate, cached, input and output tokens, and for Claude the cache TTL (5m or 1h) with the time left.

It reads the agent's own transcript on the daemon host (`~/.claude/projects`, `~/.codex/sessions`, or `~/.gemini/antigravity-cli/brain`), or OpenCode's session totals in `~/.local/share/opencode/opencode.db`, or the other harnesses' own session stores under the home directory, and sends only token counts and timestamps to the app. Input includes cached tokens, so hit rate is cached divided by input. Claude's time left counts from the last main-thread reply, and the TTL kind comes from the latest cache write. Only Claude has a TTL shown.

The plugin lists agents through Paseo's plugin API. The transcript formats belong to each provider, so a provider update may hide the pills until the plugin is updated.

This is a community plugin and is not affiliated with or endorsed by the Paseo project.

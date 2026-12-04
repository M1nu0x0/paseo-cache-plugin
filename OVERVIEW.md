Shows each Claude and Codex agent's prompt cache in its composer: session hit rate, cached, input and output tokens, and for Claude the cache TTL (5m or 1h) with the time left.

It reads the agent's own transcript on the daemon host (`~/.claude/projects` or `~/.codex/sessions`). Input includes cached tokens, so hit rate is cached divided by input. Claude's time left counts from the last main-thread reply, and the TTL kind comes from the latest cache write. Codex has no TTL shown.

This is a community plugin and is not affiliated with or endorsed by the Paseo project.

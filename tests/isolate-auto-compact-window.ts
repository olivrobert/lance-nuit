//
// Suite preload: drop the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` the developer's shell may export.
//
// The Claude Code backend reports that value as the context window
// (agents/backends/claude-code/events.ts), so an ambient value — set by any Claude Code
// session running the suite — breaks every 200k and 1M window assertion.
//
// A test that wants to EXERCISE the variable passes an explicit env to `contextWindow`.

delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;

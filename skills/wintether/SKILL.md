---
name: wintether
description: Operate Windows apps or Chrome and Edge through the Wintether MCP server.
---

Use Wintether for tasks that require interacting with Windows applications or web pages. Use Windows tools for native controls and browser chrome. Use page tools for content inside a supported browser tab.

- Call `find` to locate a window. For browser content, call `find` with `kind: tabs` and that window handle.
- For an independent Chrome or Edge profile, call `call` with `name: browser_session` and `args: {mode: dedicated}`. Use `temporary` when the profile should be removed at session end.
- For developer tools, exports, recordings, watchers or site scripts, add `engine: managed` to the session arguments. Managed sessions return tab handles directly. Discover capabilities with `tools` and `group: browser`.
- For a signed-in personal browser, use the exact window and respect the browser and Driver approval prompts. Wintether must be launched with personal access enabled by the user.
- Call `observe` for current references before acting. Use `query` to narrow long output. For native rows, use the returned snapshot prefix and row number as the ref.
- Batch known actions in `run`. After a failure, observe and resume from the first unfinished step. Navigation and a new observation can invalidate refs.
- Request `capture` when visual details matter. Use `tools` to discover action names and their underlying argument schemas.
- Call `end_session` through `call` when finished with a session you started.

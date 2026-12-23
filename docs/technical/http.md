# Browser requests

This internal protocol can change without notice. Use [MCP](mcp.md) for a program. For a screen change, follow `web/app.js` and the `reads` and `acts` maps in `src/app.ts`.

## First check

Open the Square in a paired browser. In the browser's Network panel reload the page and inspect the initial HTML. The embedded `first` block can save a separate request. Open `/api/me` at the same origin in another tab. Expect JSON with `paired` set to true and fields including the running version. In a browser that has never paired, expect `paired` set to false with no settings. This is a session check, so it does not need a write.

For a refresh check, leave two paired screens open. Change the appearance in one, then restore the original preference. Inspect the event stream and the subsequent reads in the second. A stream that stays open is normal. A response copied from the Network panel can include private data. Remove cookies and personal content before sharing it.

## Follow the screen

1. The browser loads `/`. A signed-in page embeds initial data in `first`. `GET /api/me` tells the screen about its session. `POST /api/pair` exchanges a code for a [cookie](security.md).
2. A signed-in screen reads `GET /api/settings` or groups reads under `GET /api/several`. Each query key names a read. The value carries its arguments. Check each part for an error.
3. For a change such as `POST /api/settings/set` send JSON with the same origin and session. Normal action bodies have a 1,000,000 byte limit. `site/page` and `tests/loop` allow 8,000,000. `POST /api/upload` handles binary bodies separately. `GET /files/<id>` serves a file. The download query flag requests an attachment.
4. The response can include `out` and `$page` with refreshed parts. `EventSource` listens on `/api/events`. Events name topics to refresh. On reconnect the client can send `since`. Check that a proxy streams events if a second browser stays stale.
5. `POST /api/logout` clears the browser cookie. `/healthz` and `/mcp` have separate handling before the screen session check.

When adding a read, trace its topic through `ScreenBus` and the browser fetch code. Check a fresh page, a second open page and a reconnect. For rejected requests see [troubleshooting](troubleshooting.md).

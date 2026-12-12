// What the worker process needs, and nothing else (B10, the worker within 80 MB idle). The package's main
// entry (index.ts) also loads the HTTP app (Express, the MCP server, every route), which the worker never uses.
export { closeSquare, openSquare } from './boot.js';
export { Worker } from './worker.js';

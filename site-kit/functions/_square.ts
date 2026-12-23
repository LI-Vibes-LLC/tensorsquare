// The one place that says where the kit lies. Cloudflare makes no address of a file without an onRequest.
export * from '../src/lib/square/mailbox.ts';
// Written by the build (build.ts) from src/data/square. It holds the names of open tests: only functions/ may read it, no page and no script.
export { files } from './_files.ts';

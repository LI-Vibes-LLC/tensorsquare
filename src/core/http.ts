// Node's web server without its web client. With `import http from 'node:http'` Node reads its whole fetch library at that moment too,
// because the names of both stand in one list: 40 ms at every start and several megabytes, also when nothing is ever fetched.
import type Http from 'node:http';

export const http = process.getBuiltinModule('node:http') as typeof Http;

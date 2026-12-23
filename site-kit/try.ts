// The mailbox on this computer: no Cloudflare, no account, nothing leaves the machine. The database is in memory and gone at the end.
//   node try.ts [folder with src/data/square] [port]
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { read } from './build.ts';
import { contact, live, squareDone, squareLive, squareMail, vote, type Db, type Env, type Files, type Statement } from './mailbox.ts';
import { squareJson } from './shape.ts';

/** Cloudflare's database as far as the mailbox uses it, over the SQLite inside Node. */
export function localDb(raw = new DatabaseSync(':memory:')): Db & { raw: DatabaseSync } {
  type Local = Statement & { rows(): unknown[] };
  const prepare = (sql: string, args: SQLInputValue[] = []): Local => {
    const rows = () => raw.prepare(sql).all(...args);
    return {
      rows,
      bind: (...v) => {
        // As Cloudflare does: "undefined" is a mistake, not an empty field.
        if (v.includes(undefined)) throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported for value \'undefined\'');
        return prepare(sql, v as SQLInputValue[]);
      },
      run: async () => ({ success: true, results: rows() }),
      all: async <T>() => ({ results: rows() as T[] }),
      first: async <T>() => (rows()[0] as T | undefined) ?? null,
    };
  };
  return {
    raw,
    prepare,
    batch: async (list) => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const out = list.map((s) => ({ results: (s as Local).rows() }));
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

/** The same addresses as in functions/api/. */
export async function answer(request: Request, env: Env, files: Files): Promise<Response> {
  switch (new URL(request.url).pathname) {
    case '/api/vote': return vote(request, env, files);
    case '/api/contact': return contact(request, env, files);
    case '/api/live': return live(request, env);
    case '/api/square/mail': return squareMail(request, env, files, async () => 0);
    case '/api/square/mail/done': return squareDone(request, env);
    case '/api/square/live': return squareLive(request, env);
    case '/square.json': return Response.json(squareJson(files, 'local'), { headers: { 'Cache-Control': 'no-store' } });
    default: return new Response('Not here.', { status: 404 });
  }
}

/** Answers on this machine only (127.0.0.1). Port 0 takes a free one. */
export function serve(port: number, env: Env, files: Files): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p as Buffer);
    const r = await answer(new Request(`http://${req.headers.host}${req.url}`, { method: req.method ?? 'GET', headers: Object.entries(req.headers).map(([k, v]): [string, string] => [k, String(v)]), ...(parts.length ? { body: Buffer.concat(parts) } : {}) }), env, files);
    res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
  });
  return new Promise((done, failed) => {
    server.once('error', failed).listen(port, '127.0.0.1', () => {
      const at = server.address();
      done({ url: `http://127.0.0.1:${typeof at === 'object' && at ? at.port : port}`, close: () => server.close() });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const { files, wrong } = read(process.argv[2] ?? path.join(import.meta.dirname, 'examples'));
  if (wrong.length) throw new Error(wrong.join('\n'));
  const key = 'a-key-for-this-computer', { url } = await serve(Number(process.argv[3] ?? 8788), { MAIL_DB: localDb(), SQUARE_KEY: key }, files);
  console.log(`The mailbox answers on ${url}. Ctrl+C ends it. In another window (Git Bash, cmd, or a terminal on Mac or Linux):

curl ${url}/square.json
curl -H "Origin: ${url}" -H "Content-Type: application/json" -d "{\\"id\\":\\"test_boat\\",\\"choice\\":\\"A\\",\\"voter\\":\\"11111111-1111-4111-8111-111111111111\\"}" ${url}/api/vote
curl -H "Accept: application/json" -d "kind=test&subject=An+idea&message=Compare+two+maps&submission_id=01890000-0000-7000-8000-000000000001" ${url}/api/contact
curl -H "Authorization: Bearer ${key}" ${url}/api/square/mail`);
}

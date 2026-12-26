// What strangers must not read in a report, in the forms it really comes in, and what has to stay so that the report still helps. Made-up names and keys.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mask, type Private } from '../src/mask.ts';

const HEX = '7f3a9b2c4d5e6f708192a3b4c5d6e7f87f3a9b2c4d5e6f708192a3b4c5d6e7f8', HOME = '/home/dana';
const name = (say: string, by = '[a project]'): Private => ({ say, by, kind: 'name' }), said = (say: string): Private => ({ say, by: '[something you settled]', kind: 'text' });
const to = (t: string, l: Private[] = []) => mask(t, l, HOME).text;

test('Every key, password and code goes, with all of its value', () => {
  for (const [a, b] of [
    [`the key is ${HEX}.`, 'the key is [a key].'], [`${HEX}`, '[a key]'], ['Pairing code: ABCDE-FGHJK', 'Pairing code: [a key]'], ['type ABCDE-FGHJK there', 'type [a code] there'],
    ['http://127.0.0.1:7777/#pair=ABCDE-FGHJK&t3=1', 'http://127.0.0.1:7777/[…]'], ['http://localhost:7777/callback?code=realisticFake4', 'http://localhost:7777/[…]'], ['https://github.com/LI-Vibes-LLC/tensorsquare/issues/new?body=http%3A%2F%2F127.0.0.1%2F%23pair%3DABCDE', 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/new[…]'],
    ['DB_PASSWORD=passphrase', 'DB_PASSWORD=[a key]'], ['password="correct horse cobalt" next', 'password=[a key] next'], ["secret: 'two words', ok", 'secret: [a key], ok'], ['password="correct horse', 'password=[a key]'], ['{"token": "abc", "n": 1}', '{"token": [a key], "n": 1}'], ['the passphrase is blue-moon', 'the passphrase is [a key]'],
    ['Authorization: Bearer abc.def ghi', 'Authorization: [a key]'], ['cookie: ts=abc; theme=dark', 'cookie: [a key]'], ['curl -H "Bearer abcdefgh"', 'curl -H "[a key]'.replace('"[', '"Bearer [')], [`ghp_${'A'.repeat(36)}`, '[a key]'], [`sk-ant-api03-${'a'.repeat(40)}`, '[a key]'], ['postgres://u:p@db.acme.com/x', '[an address]'],
    ['AKIAEXAMPLEA12345678', '[a key]'], [`AIza${'F'.repeat(35)}`, '[a key]'], ['whsec_ffffffffff/dddddddddddddddddddd', '[a key]'], ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxdWlsdCJ9.abCdefghij123456789', '[a key]'],
    ['payload="{\\"password\\":\\"WinterSnow27\\",\\"token\\":\\"Fiesta9winter\\"}"', 'payload="{\\"password\\":[a key],\\"token\\":[a key]}"'], ['DB_PASSWORD=river,lake92 next', 'DB_PASSWORD=[a key] next'], ['pair abcde-fghjk or code ABCDEFGHJK', 'pair [a code] or code [a code]'], ['password: the horse', 'password: [a key] horse'],
    ['t3 serve --port 3773 --token r8Kd02mPq1 --password Winter2026', 't3 serve --port 3773 --token [a key] --password [a key]'], ['OPENAI_KEY=k3yMadeUp0001 SMTP_PW=Winter2026 X_AUTH=abc', 'OPENAI_KEY=[a key] SMTP_PW=[a key] X_AUTH=[a key]'], ['My password Winter2026 worked.', 'My password [a key] worked.'], ['curl -u dana:hunter2 https://nodejs.org/', 'curl -u [a key] https://nodejs.org/'], ['sshpass -p hunter2 ssh x', 'sshpass -p [a key] ssh x'], ['password: correct horse battery staple', 'password: [a key]'], ['the password is bluemoon.', 'the password is [a key].'],
    ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', '[a key]'],
  ] as const) assert.equal(to(a), b, a);
  for (const t of ['The password was changed.', "fetch(url, { credentials: 'include' })", 'The password is not accepted.', 'The password is wrong.', 'the password box is empty', 'token expired at 12:00', 'max_tokens: 64000 > 8192', '{"input_tokens":1532,"output_tokens":20}', 'My password is stored there', 'tensorsquare setup --json --port 7777', 'Error: unexpected token: the service went away', 'token: expected string', 'code completely broken', 'ERROR-LEVEL and EADDR-INUSE', 'commit a3b21c8d159db8cebf6cdd8cb786ea2ab15542ec', 'Cannot read properties of undefined (reading "token")', 'token: undefined', 'password = null;', 'The password is wrong', 'It asks for the pin.']) assert.equal(to(t), t);
});

test('Addresses go, of people, machines and pages, and what is everybody’s stays', () => {
  for (const [a, b] of [
    ['see https://square.dana-example.com/x?y=1.', 'see [an address].'], ['https://chatgpt.com/c/abc-def', '[an address]'], ['https://github.com/dana/secret-app', '[an address]'], ['https://github.com/LI-Vibes-LLC/tensorsquare/issues/3', 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/3'],
    ['wss://box.example-net.ts.net:8444/', '[an address]'], ['on box.example-net.ts.net now', 'on [an address] now'], ['square.private-domain.com is down', '[an address] is down'], ['https://user:pw@nodejs.org/x', '[an address]'],
    ['https://api.openai.com/v1/files/file-Lotus123/content', '[an address]'], ['https://registry.npmjs.org/@orchid/board-salary - Not found', '[an address] - Not found'], ['https://registry.npmjs.org/secret-division/-/payroll.tgz', '[an address]'], ['https://localhost:7777/api/clients/Orchid-HR/view?search=x', 'https://localhost:7777/[…]'], ['http://127.0.0.1:7777/w/OrchidHR', 'http://127.0.0.1:7777/[…]'],
    ['orchid-dev.alpha.ts.net:8443/board/payroll?code=oneTime44', '[an address]'], ['github.com/my-company/admin/issues/19 and github.com/LI-Vibes-LLC/tensorsquare', '[an address] and github.com/LI-Vibes-LLC/tensorsquare'], ['POST http://127.0.0.1:7777/api/bank/settle?sync=1', 'POST http://127.0.0.1:7777/api/bank/settle[…]'],
    ['alice@123mail.com', '[e-mail]'], ['bob@100.64.0.7:/finance', '[an address]'], ['remote origin git@github.com:acme-gmbh/merger-model.git', 'remote origin [an address]'], ['Could not resolve hostname git.acme-gruppe.zz: Name', 'Could not resolve hostname [an address]: Name'], ['getaddrinfo ENOTFOUND db.acme.corp', 'getaddrinfo ENOTFOUND [an address]'], ['git.acme.studio and shop.acme.se', '[an address] and [an address]'], ['alice@büro.example wrote', '[e-mail] wrote'], ['dana@example.org, and', '[e-mail], and'], ['jo@pc:~/x', '[an address]'], ['jo@pc said', '[a login] said'],
    ['100.64.1.2:80 and fd7a:115c:a1e0::12:3456', '[an address]:80 and [an address]'], ['from 10.0.0.7.', 'from [an address].'],
  ] as const) assert.equal(to(a), b, a);
  for (const t of ['http://127.0.0.1:7777/api/report failed', 'https://nodejs.org/dist/v24.24.0/', 'version 1.9.0.22 on 127.0.0.1', 'at 12:34:56, [::]:7777 and ::1', 't3@0.1.17 and @anthropic-ai/claude-code', 'index.ts calls rules.js', '0.2.0-alpha.8', 'Chrome/143.0.0.0 Edg/143.0.0.0', 'host: 127.0.0.1', 'tensorsquare-update.service', 'commit 645097d', 'npm i t3@latest', 'T3 CODE version: 1.9.0.22.', 'GET /api/bank/settle 500, GET /w/0123456789ab/app.js', 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code', 'https://api.anthropic.com/v1/messages']) assert.equal(to(t), t);
});

test('Folders say whose they are, so only the file and our own folders stay', () => {
  for (const [a, b] of [
    ['/home/dana/work/acme/src/index.ts:12', '~/…/index.ts:12'], ['at /home/dana/x.js', 'at ~/x.js'], ['C:\\Users\\Dana Lee\\secrets.txt', '~\\secrets.txt'], ['/Users/dana/Clients/Acme/a.txt', '~/…/a.txt'], ['/home/dana/.tensorsquare/data/square.db', '~/.tensorsquare/data/square.db'], ['/srv/acme/site/x.js failed', '/…/x.js failed'],
    ['/home/alex/Project Meridian/private/file.ts:9', '~/…/file.ts:9'], ['"/home/jo/Blue whale/Payroll/file.ts"', '"~/…/file.ts"'], ['c:\\users\\Nova Lee\\Personal\\server.log', '~\\…\\server.log'], ['~/clients/OrchidHR/src/main.ts', '~/…/main.ts'], ['/tmp/OrchidHR/src/main.ts', '/…/main.ts'], ['/home/jo/.codex/sessions/OrchidHR/notes.txt', '~/.codex/…/notes.txt'],
    ['at async file:///home/dev/.tensorsquare/app/src/setup.ts:169:33', 'at async file://~/.tensorsquare/app/src/setup.ts:169:33'], ['at file:///srv/acme/x/y.ts:1', 'at file:///…/y.ts:1'],
    ['"cwd":"C:\\\\Users\\\\dturner\\\\Clients\\\\acme-merger","file":"C:\\\\Users\\\\dturner\\\\Clients\\\\x\\\\pricing.ts"', '"cwd":"~\\\\…","file":"~\\\\…\\\\pricing.ts"'], ['PWD=/home/dana/x/y ; USER=root', 'PWD=~/… ; USER=root'], ['spawn /home/dana/.local/bin/claude ENOENT', 'spawn ~/.local/bin/claude ENOENT'], ['cwd: /home/dana/work/acme-merger', 'cwd: ~/…'], ['/srv/acme/site is full', '/… is full'], ['D:\\\\clients\\\\acme\\\\app.exe', 'D:\\\\…\\\\app.exe'],
    ['D:\\clients\\acme\\app.exe', 'D:\\…\\app.exe'], ['/home/dana went to a/b', '~ went to a/b'],
  ] as const) assert.equal(to(a), b, a);
  for (const t of ['/etc/passwd', '/usr/local/bin/node', '/api/make', 'and/or', 'C:\\Program Files\\Git\\bin']) assert.equal(to(t), t);
});

test('Names go as whole words, however they are joined, and one inside another leaves no rest', () => {
  const l = [name('Garden shop'), name('Orchid'), name('Orchid code amber', '[on your never-say list]'), name('jo', '[your user]'), name('X', '[on your never-say list]'), name('[red]+ (Q)?'), name('OX'), name('jo$', '[your user]'), said('CEO resigns.'), said('Kappa-447 until 9 May')];
  for (const [a, b] of [
    ['The garden-shop and GARDEN SHOP', 'The [a project] and [a project]'], ['Orchid code amber blooms', '[on your never-say list] blooms'], ['Orchids and Orchid', 'Orchids and [a project]'], ['jo joined Joanna', '[your user] joined Joanna'], ['X root', '[on your never-say list] root'],
    ['a [red]+ (Q)? b', 'a [a project] b'], ['~/OX', '~/[a project]'], ['on OX', 'on [a project]'], ['user jo$ ok', 'user [your user] ok'], ['The CEO   resigns, on Friday', 'The [something you settled], on Friday'], ['CEO RESIGNS', '[something you settled]'], ['kappa-447 until 9 may!', '[something you settled]!'],
  ] as const) assert.equal(to(a, l), b, a);
});

test('Nothing is masked twice, and no sign is cut in half', () => {
  const l = ['HR', 'list', 'say', 'never'].map((x) => name(x, '[on your never-say list]')), r = mask('HR '.repeat(50), l, HOME);
  assert.equal(r.text, '[on your never-say list] '.repeat(50));
  assert.equal(r.n, 50);
  assert.ok(mask('a\ud83d b', [], '').text.isWellFormed());
  assert.equal(mask('', [], '').n, 0);
  // Long, with a memory of some size: this is waited for.
  const many = Array.from({ length: 3000 }, (_, i) => said(`Decision number ${i} is that thing ${i * 7} holds.`)), t0 = performance.now();
  mask('Some words about a screen that is empty. '.repeat(500), many, HOME);
  assert.ok(performance.now() - t0 < 1500);
  // Nothing an agent can send holds the app up.
  for (const x of ['A', 'a.', '/a', 'x@', '"', 'token: ', '1.', ':a', 'A b/', '~', '\\"', 'a@b.', '/home/x/A b/']) { const t1 = performance.now(); mask(x.repeat(20_000 / x.length), [], HOME); assert.ok(performance.now() - t1 < 900, `${x} takes ${Math.round(performance.now() - t1)} ms`); }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tried, type Step } from '../src/square/tried.ts';
import { shop } from './square-parts.ts';

const file = (p: string): Step => ({ type: 'file_change', status: 'completed', text: `${p}\ndiff --git "a/${p}" "b/${p}"` }), run = (commandInput: string, commandOutput = '', status = 'completed'): Step => ({ type: 'command_execution', status, commandInput, commandOutput });
test('What was run after the last change, said as a fact', () => {
  const how = (...l: Step[]) => tried(l)?.how ?? null;
  assert.equal(how(run('npm test', '3 passed')), null, 'nothing was changed');
  assert.equal(how(file('/a/notes.md')), null, 'words need no run');
  assert.equal(how(run('npm test', '3 passed'), file('/a/x.ts')), 'none', 'the tests were before the change');
  assert.equal(how(file('/a/x.ts'), run('git status && ls -la')), 'none', 'looking is not trying');
  assert.equal(how(file('/a/x.ts'), run('cd /a && npm test 2>&1 | tail -5', 'pass 6\nfail 0')), 'passed');
  assert.equal(how(file('C:\\a\\x.py'), run('pytest -q', '1 failed, 5 passed')), 'failed');
  assert.equal(how(file('/a/x.go'), run('go test ./...', '/bin/bash: go: command not found')), 'failed');
  assert.equal(how(file('/a/x.ts'), run('node x.ts', '42')), 'ran');
  assert.equal(how(run('cat > /a/x.py <<EOF\nprint(1)\nEOF')), 'none', 'a file written by a command is a change');
  assert.equal(how(run('cat > /a/x.py <<EOF\nprint(1)\nEOF\npython /a/x.py', '1')), 'ran');
  assert.deepEqual(tried([file('/a/x.ts'), file('/a/x.ts'), file('/a/y.ts')]), { files: 2, how: 'none' });
  assert.deepEqual(tried([file('/a/x.html'), file('/a/y.css')]), { files: 2, page: true, how: 'none' });
});
test('A finished task carries it, once for each state of the task', async (t) => {
  const { t3, p, get } = await shop(t) as any, x = t3.add({ title: 'Search', projectId: 'p1', status: 'completed' }, [['you', 'Go.'], ['agent', 'Done.']]);
  t3.did(x.threadId, ['/s/search.ts'], ['npm test', '4 passed'], ['/s/search.ts']);
  await p.hub.sync();
  const row = async () => (await get('make')).tasks.find((y: any) => y.thread_id === x.threadId);
  assert.deepEqual(JSON.parse((await row()).tried), { files: 1, how: 'none' });
  const reads = () => t3.calls.filter((c: any) => c.args.view === 'activity').length, n = reads();
  await p.hub.sync();
  assert.equal(reads(), n, 'not read again while nothing moved');
  t3.did(x.threadId, ['/s/search.ts'], ['npm test', '4 passed']);
  x.updatedAt = new Date(Date.now() + 1000).toISOString();
  await p.hub.sync();
  assert.equal(JSON.parse((await row()).tried).how, 'passed');
});

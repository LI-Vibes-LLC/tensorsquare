import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { readPost } from '../web/post.js';

const P = ['x', 'github', 'reddit', 'hn', 'bluesky'], read = (s: string) => { const r = readPost(s, P); return [r.handle, r.place, r.kind, r.text]; };
test('A post copied whole says who, where and what by itself', () => {
  assert.deepEqual(read('Ada Lane\n@adalane\n·\n2h\nLove this. Please add a dark mode!\n12\n3\n1.2K'), ['@adalane', 'x', 'request', 'Love this. Please add a dark mode!']);
  assert.deepEqual(read('Ada Lane\n@adalane\n·\nDec 21\nDoes it run on a Mac?\nTwo lines.\nReally?'), ['@adalane', 'x', 'question', 'Does it run on a Mac?\nTwo lines.\nReally?']);
  assert.deepEqual(read('https://x.com/adalane/status/1234567890\nThis saved my week.'), ['@adalane', 'x', 'reply', 'This saved my week.']);
  assert.deepEqual(read('adalane commented 2 hours ago\nIt stops when I rename a folder.\nhttps://github.com/example/harbor/issues/4'), ['@adalane', 'github', 'reply', 'It stops when I rename a folder.']);
  assert.deepEqual(read('u/adalane • 3h ago\nAny plans for Windows?'), ['@adalane', 'reddit', 'request', 'Any plans for Windows?']);
  assert.deepEqual(read('Ada\n@ada.bsky.social\n· \n5m\nNice.'), ['@ada.bsky.social', 'bluesky', 'reply', 'Nice.']);
});
test('Plain words stay as they are', () => {
  assert.deepEqual(read('Just what somebody said to me at lunch.'), ['', 'x', 'reply', 'Just what somebody said to me at lunch.']);
  assert.deepEqual(read('3 things I like:\n1. speed\n2. looks'), ['', 'x', 'reply', '3 things I like:\n1. speed\n2. looks']);
  assert.equal(readPost('', P).text, '');
  assert.equal(readPost('Hi', ['x', 'other']).place, 'x');
  assert.equal(readPost('https://github.com/a/b Hi there', ['x', 'other']).place, 'other', 'a place without a name of its own here');
});

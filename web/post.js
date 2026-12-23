// Reads who said it, where, and the link from a post that was copied whole, so that nobody fills in a form for it. Rules only. The owner sees what was read, and can change it.
const PLACES = [[/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//i, 'x'], [/^https:\/\/(?:www\.)?github\.com\//i, 'github'], [/^https:\/\/(?:\w+\.)?reddit\.com\//i, 'reddit'], [/^https:\/\/news\.ycombinator\.com\//i, 'hn'], [/^https:\/\/bsky\.app\//i, 'bluesky'], [/^https:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i, 'youtube']];
const WHEN = /^(?:·|•|\d+\s?(?:s|m|min|h|hr|d|w|mo|y)\.?(?: ago)?|(?:\d+|an?) (?:second|minute|hour|day|week|month|year)s? ago|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:, \d{4})?|reply|share|follow|show more|translate post)$/i;
export function readPost(raw, places) {
  const url = /https:\/\/[^\s"'<>()]+/.exec(raw)?.[0]?.replace(/[.,]$/, '') ?? '', lines = String(raw).replace(url, ' ').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let handle = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(\w{1,15})\/status/i.exec(url)?.[1] ?? '', from = 0;
  // The head of a copied post: a name, @handle, a dot, the time. Six lines at most, and only while they look like that.
  const at = lines.slice(0, 4).findIndex((l) => /^@[\w.-]{1,60}$/.test(l) || /^@[\w.-]{1,60}\s*[·•]/.test(l)), one = /^(?:u\/)?([\w-]{2,39}) (?:commented|opened|[·•]|\d+ \w+ ago)/i.exec(lines[0] ?? '');
  if (at >= 0) (handle ||= /^@([\w.-]+)/.exec(lines[at])[1]), (from = at + 1);
  else if (one) (handle ||= one[1]), (from = 1);
  while (from < Math.min(lines.length, 8) && WHEN.test(lines[from])) from++;
  let end = lines.length;
  while (end > from + 1 && (WHEN.test(lines[end - 1]) || /^[\d.,]+[KM]?$/.test(lines[end - 1]))) end--; // likes and views below it
  const text = lines.slice(from, end).join('\n') || lines.join('\n'), place = PLACES.find(([re]) => re.test(url))?.[1] ?? (/^u\//.test(lines[0] ?? '') ? 'reddit' : /\.bsky\.social/.test(handle) ? 'bluesky' : 'x');
  const kind = /\b(?:please|pls|would love|wish|could you add|can you add|feature request|any plans|missing|should (?:have|support))\b/i.test(text) ? 'request' : /\?\s*$/.test(text) ? 'question' : 'reply';
  return { text, handle: handle ? `@${handle}` : '', url, place: places.includes(place) ? place : places.includes('other') ? 'other' : places[0], kind };
}

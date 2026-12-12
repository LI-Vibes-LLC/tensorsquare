// A word-level diff of two versions of a message (original vs delivered), for Needs you and Conversations.
// Plain LCS over words and spaces; long texts fall back to showing both sides whole.

type Part = { op: 'same' | 'del' | 'ins'; text: string };

const MAX_TOKENS = 1500;

export function diffWords(a: string, b: string): Part[] | null {
  const x = a.split(/(\s+)/);
  const y = b.split(/(\s+)/);
  if (x.length > MAX_TOKENS || y.length > MAX_TOKENS) return null;
  const n = x.length;
  const m = y.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  }
  const out: Part[] = [];
  const push = (op: Part['op'], text: string) => {
    const last = out[out.length - 1];
    if (last && last.op === op) last.text += text;
    else out.push({ op, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      push('same', x[i]!);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) push('del', x[i++]!);
    else push('ins', y[j++]!);
  }
  while (i < n) push('del', x[i++]!);
  while (j < m) push('ins', y[j++]!);
  return out;
}

export function Diff({ before, after }: { before: string; after: string }) {
  const parts = diffWords(before, after);
  if (!parts) {
    return (
      <div className="diff">
        <del>{before}</del>
        {'\n\n'}
        <ins>{after}</ins>
      </div>
    );
  }
  return (
    <div className="diff" aria-label="Changes from the original">
      {parts.map((p, k) => (p.op === 'same' ? <span key={k}>{p.text}</span> : p.op === 'del' ? <del key={k}>{p.text}</del> : <ins key={k}>{p.text}</ins>))}
    </div>
  );
}

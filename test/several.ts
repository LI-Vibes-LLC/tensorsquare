// The page asks for several parts in one request. The made-up servers in the tests of the screens know them one by one: this takes such a request apart, asks them, and puts the answers together as the real one does.
// No test in here.
type Reply = { ok: boolean; status: number; json: () => Promise<any> };

export function takesSeveral(): void {
  const g = globalThis as Record<string, any>, one = g.fetch as (url: string, o?: object) => Promise<Reply>;
  g.fetch = async (url: string, o?: object): Promise<Reply> => {
    if (!String(url).startsWith('/api/several?')) return one(url, o);
    const asked = [...new URLSearchParams(String(url).split('?')[1])], got = await Promise.all(asked.map(async ([part, words]) => {
      const q = words.replace(/&?was=\w+/, ''), r = await one(`/api/${part}${q ? `?${q}` : ''}`);
      return { part, r, json: await r.json() };
    }));
    const out = got.find((x) => x.r.status === 401);
    return out ? { ...out.r, json: async () => out.json } : { ok: true, status: 200, json: async () => Object.fromEntries(got.map((x) => [x.part, x.r.ok ? { mark: 'x', data: x.json } : { error: x.json.error }])) };
  };
}

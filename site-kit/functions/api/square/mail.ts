// GET /api/square/mail, for the Square only.
import { files, squareMail, type Db, type Env } from '../../_square.ts';

/** How many are on the news list, and nothing else about it. BETA_DB and news_signups are examples: put in the names of your own list. Without one it answers null. */
async function signups(db: Db | undefined): Promise<number | null> {
  return (await db?.prepare('SELECT COUNT(*) AS n FROM news_signups').first<{ n: number }>())?.n ?? null;
}

export const onRequest = (c: { request: Request; env: Env & { BETA_DB?: Db } }): Promise<Response> => squareMail(c.request, c.env, files, () => signups(c.env.BETA_DB));

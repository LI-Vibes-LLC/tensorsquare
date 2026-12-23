// POST and GET /api/vote. The rules are in mailbox.ts.
import { files, vote, type Env } from '../_square.ts';

export const onRequest = (c: { request: Request; env: Env }): Promise<Response> => vote(c.request, c.env, files);

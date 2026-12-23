// GET /api/live: the last picture the Square sent.
import { live, type Env } from '../_square.ts';

export const onRequest = (c: { request: Request; env: Env }): Promise<Response> => live(c.request, c.env);

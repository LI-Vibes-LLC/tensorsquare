// POST /api/square/mail/done, for the Square only.
import { squareDone, type Env } from '../../../_square.ts';

export const onRequest = (c: { request: Request; env: Env }): Promise<Response> => squareDone(c.request, c.env);

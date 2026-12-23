// PUT /api/square/live, for the Square only.
import { squareLive, type Env } from '../../_square.ts';

export const onRequest = (c: { request: Request; env: Env }): Promise<Response> => squareLive(c.request, c.env);

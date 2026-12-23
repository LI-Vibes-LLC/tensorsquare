// POST /api/contact: "Report or suggest". The rules are in mailbox.ts. It answers at the address of a form your site may have already, so copy it only when messages should come to the Square.
import { contact, files, type Env } from '../_square.ts';

export const onRequest = (c: { request: Request; env: Env }): Promise<Response> => contact(c.request, c.env, files);

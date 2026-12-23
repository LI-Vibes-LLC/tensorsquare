// Writes a small made-up database in the shape of an earlier TensorBank, for trying `tensorsquare bring-over` by hand: node test/old-bank.mjs <file>
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec(`CREATE TABLE records(id TEXT PRIMARY KEY, kind TEXT, type TEXT, title TEXT, project TEXT, source TEXT, body_md TEXT, origin_kind TEXT, review_state TEXT, lifecycle_state TEXT, is_fixture INTEGER, source_created_at TEXT, observed_at TEXT, created_at TEXT);
INSERT INTO records VALUES('r1','source','note','Postage','Example shop','manual','The Alder box costs 6 euros 40 to send.','owner','confirmed','active',0,NULL,NULL,'2026-10-20T09:00:00.000Z');
INSERT INTO records VALUES('r2','source','activity','A task','Example shop','tensorsquare','A task began.','system','confirmed','active',0,NULL,NULL,'2026-10-21T09:00:00.000Z');`);
db.close();

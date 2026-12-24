BEGIN TRANSACTION;
CREATE TABLE changes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, state TEXT NOT NULL,
  site TEXT NOT NULL, path TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', roots TEXT NOT NULL DEFAULT '[]',
  batch INTEGER, seen_by TEXT, seen_at REAL, sent_at REAL, done_at REAL, confirmed_at REAL,
  created REAL NOT NULL, updated REAL NOT NULL, data TEXT NOT NULL);
INSERT INTO "changes" VALUES(1,'edit','applied','http://localhost:55194','/legacy','','[]',NULL,NULL,NULL,NULL,NULL,NULL,1.796909261649755954e+09,1.796909261649755954e+09,'{"before": "In order to read.", "after": "To read.", "block": {"kind": "paragraph"}, "refs": [], "before_segs": [["In order to read.", []]], "after_segs": [["To read.", []]]}');
INSERT INTO "changes" VALUES(2,'edit','applied','http://localhost:55194','/legacy','','[]',NULL,NULL,NULL,NULL,NULL,NULL,1.796909261650127887e+09,1.796909261650127887e+09,'{"before": "In order to write.", "after": "To write.", "block": {"kind": "paragraph"}, "refs": [], "before_segs": [["In order to write.", []]], "after_segs": [["To write.", []]]}');
INSERT INTO "changes" VALUES(3,'note','sent','http://localhost:55194','/legacy','','[]',NULL,NULL,NULL,1.0,NULL,NULL,1.796909261650480985e+09,1.796909261650829076e+09,'{"note": "Source?", "before": "Old passage.", "quote": "Old passage.", "block": {"kind": "paragraph"}}');
CREATE TABLE maps(prefix TEXT PRIMARY KEY, folder TEXT NOT NULL);
CREATE TABLE sites(site TEXT PRIMARY KEY, policy TEXT, port INTEGER);
CREATE TABLE waiters(pid INTEGER PRIMARY KEY, agent TEXT, here TEXT, beat REAL);
CREATE INDEX by_page ON changes(site, path, state);
CREATE INDEX by_state ON changes(state);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('changes',3);
COMMIT;

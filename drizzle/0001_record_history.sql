ALTER TABLE shared_records ADD COLUMN change_event TEXT;
--> statement-breakpoint
CREATE TABLE record_history (id INTEGER PRIMARY KEY, section TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, event TEXT NOT NULL);
--> statement-breakpoint
CREATE TRIGGER record_history_update AFTER UPDATE OF change_event ON shared_records
WHEN NEW.change_event IS NOT NULL AND NEW.change_event IS NOT OLD.change_event
BEGIN
  INSERT INTO record_history(section,event) VALUES(NEW.section,NEW.change_event);
END;
--> statement-breakpoint
CREATE TRIGGER record_history_insert AFTER INSERT ON shared_records
WHEN NEW.change_event IS NOT NULL
BEGIN
  INSERT INTO record_history(section,event) VALUES(NEW.section,NEW.change_event);
END;

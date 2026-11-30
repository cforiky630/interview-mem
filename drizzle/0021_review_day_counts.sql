CREATE TABLE review_day_counts (
  user_id text NOT NULL,
  local_day date NOT NULL,
  event_count integer NOT NULL,
  PRIMARY KEY (user_id, local_day)
);
--> statement-breakpoint
CREATE TABLE review_day_rebuilds (
  user_id text PRIMARY KEY,
  transaction_id bigint NOT NULL
);
--> statement-breakpoint
-- The next migration repairs legacy fixed offsets. Restrict this first backfill
-- to named zones so older backup data cannot abort the migration transaction.
WITH named_zones AS MATERIALIZED (SELECT DISTINCT lower(name) AS name FROM pg_timezone_names)
INSERT INTO review_day_counts(user_id, local_day, event_count)
SELECT e.user_id, (e.created_at AT TIME ZONE coalesce(z.name, 'Asia/Shanghai'))::date, count(*)::int
FROM review_events e LEFT JOIN preferences p ON p.user_id = e.user_id
LEFT JOIN named_zones z ON z.name = lower(p.time_zone)
GROUP BY 1, 2;
--> statement-breakpoint
CREATE FUNCTION shiyi_adjust_review_day(account text, occurred_at timestamptz, change integer)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  zone text;
  day date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(account, 1936222578));
  IF EXISTS (SELECT 1 FROM review_day_rebuilds WHERE user_id = account
             AND transaction_id = pg_current_xact_id()::text::bigint) THEN
    RETURN;
  END IF;
  SELECT time_zone INTO zone FROM preferences WHERE user_id = account;
  day := (occurred_at AT TIME ZONE coalesce(zone, 'Asia/Shanghai'))::date;
  INSERT INTO review_day_counts(user_id, local_day, event_count)
  VALUES (account, day, change)
  ON CONFLICT (user_id, local_day) DO UPDATE
    SET event_count = review_day_counts.event_count + excluded.event_count;
  IF change < 0 THEN
    DELETE FROM review_day_counts WHERE user_id = account AND local_day = day AND event_count = 0;
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_update_review_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM shiyi_adjust_review_day(OLD.user_id, OLD.created_at, -1); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM shiyi_adjust_review_day(NEW.user_id, NEW.created_at, 1); END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER shiyi_review_days
  AFTER INSERT OR UPDATE OF user_id, created_at OR DELETE ON review_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shiyi_update_review_days();
--> statement-breakpoint
CREATE FUNCTION shiyi_rebuild_review_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.time_zone = 'Asia/Shanghai' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.time_zone = NEW.time_zone THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id, 1936222578));
  DELETE FROM review_day_counts WHERE user_id = NEW.user_id;
  INSERT INTO review_day_counts(user_id, local_day, event_count)
  SELECT NEW.user_id, (created_at AT TIME ZONE NEW.time_zone)::date, count(*)::int
  FROM review_events WHERE user_id = NEW.user_id GROUP BY 2;
  INSERT INTO review_day_rebuilds(user_id, transaction_id)
  VALUES (NEW.user_id, pg_current_xact_id()::text::bigint)
  ON CONFLICT (user_id) DO UPDATE SET transaction_id = excluded.transaction_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Acquire the rollup lock at commit, after the application's business row locks.
CREATE CONSTRAINT TRIGGER shiyi_review_zone
  AFTER INSERT OR UPDATE OF time_zone ON preferences
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shiyi_rebuild_review_days();

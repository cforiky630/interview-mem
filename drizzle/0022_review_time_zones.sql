CREATE FUNCTION shiyi_is_review_offset(zone text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT zone ~ '^[+-](0[0-9]|1[0-9]|2[0-3])(:?[0-5][0-9])?$'
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_review_local_day(occurred_at timestamptz, zone text)
RETURNS date LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN shiyi_is_review_offset(zone) THEN
    ((occurred_at AT TIME ZONE 'UTC') + make_interval(mins =>
      (CASE WHEN left(zone, 1) = '-' THEN -1 ELSE 1 END) *
      (substring(zone FROM 2 FOR 2)::integer * 60 +
        coalesce(nullif(substring(replace(zone, ':', '') FROM 4 FOR 2), '')::integer, 0))))::date
    ELSE (occurred_at AT TIME ZONE coalesce(zone, 'Asia/Shanghai'))::date END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shiyi_adjust_review_day(account text, occurred_at timestamptz, change integer)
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
  day := shiyi_review_local_day(occurred_at, zone);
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
CREATE OR REPLACE FUNCTION shiyi_rebuild_review_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.time_zone = 'Asia/Shanghai' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.time_zone = NEW.time_zone THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id, 1936222578));
  DELETE FROM review_day_counts WHERE user_id = NEW.user_id;
  INSERT INTO review_day_counts(user_id, local_day, event_count)
  SELECT NEW.user_id, shiyi_review_local_day(created_at, NEW.time_zone), count(*)::int
  FROM review_events WHERE user_id = NEW.user_id GROUP BY 2;
  INSERT INTO review_day_rebuilds(user_id, transaction_id)
  VALUES (NEW.user_id, pg_current_xact_id()::text::bigint)
  ON CONFLICT (user_id) DO UPDATE SET transaction_id = excluded.transaction_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
LOCK TABLE preferences, review_events IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Legacy backups could store unvalidated zones. Preserve fixed offsets with ISO
-- semantics and replace unsupported values with the application's default.
WITH named_zones AS MATERIALIZED (
  SELECT DISTINCT lower(name) AS name FROM pg_timezone_names
  WHERE lower(name) NOT IN ('localtime', 'factory', 'etc/unknown')
    AND name NOT LIKE 'posix/%' AND name NOT LIKE 'right/%'
)
UPDATE preferences p SET time_zone = 'Asia/Shanghai'
WHERE NOT shiyi_is_review_offset(p.time_zone)
  AND NOT EXISTS (SELECT 1 FROM named_zones z WHERE z.name = lower(p.time_zone));
--> statement-breakpoint
DELETE FROM review_day_counts d USING preferences p
WHERE d.user_id = p.user_id AND shiyi_is_review_offset(p.time_zone);
--> statement-breakpoint
INSERT INTO review_day_counts(user_id, local_day, event_count)
SELECT p.user_id, shiyi_review_local_day(e.created_at, p.time_zone), count(*)::int
FROM preferences p JOIN review_events e ON e.user_id = p.user_id
WHERE shiyi_is_review_offset(p.time_zone) GROUP BY 1, 2;

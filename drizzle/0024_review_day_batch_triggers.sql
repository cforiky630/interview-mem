CREATE TABLE review_day_pending (
  transaction_id bigint NOT NULL,
  user_id text NOT NULL,
  observed_zone text NOT NULL,
  PRIMARY KEY (transaction_id, user_id)
);
--> statement-breakpoint
CREATE TABLE review_day_pending_deltas (
  transaction_id bigint NOT NULL,
  user_id text NOT NULL,
  local_day date NOT NULL,
  delta integer NOT NULL,
  PRIMARY KEY (transaction_id, user_id, local_day)
);
--> statement-breakpoint
DROP TRIGGER shiyi_review_days ON review_events;
--> statement-breakpoint
CREATE FUNCTION shiyi_stage_review_days_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  txid bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM new_rows) THEN
    RETURN NULL;
  END IF;
  WITH zones AS MATERIALIZED (
    SELECT u.user_id, coalesce(p.time_zone, 'Asia/Shanghai') AS zone
    FROM (SELECT DISTINCT user_id FROM new_rows) u
    LEFT JOIN preferences p ON p.user_id = u.user_id
  ), pending AS (
    INSERT INTO review_day_pending(transaction_id, user_id, observed_zone)
    SELECT txid, z.user_id, z.zone
    FROM zones z
    ON CONFLICT (transaction_id, user_id) DO UPDATE
      SET observed_zone = CASE
        WHEN review_day_pending.observed_zone = excluded.observed_zone
        THEN review_day_pending.observed_zone
        ELSE ''
      END
  )
  INSERT INTO review_day_pending_deltas(transaction_id, user_id, local_day, delta)
  SELECT txid, n.user_id, shiyi_review_local_day(n.created_at, z.zone), count(*)::integer
  FROM new_rows n
  JOIN zones z ON z.user_id = n.user_id
  GROUP BY 2, 3
  ON CONFLICT (transaction_id, user_id, local_day) DO UPDATE
    SET delta = review_day_pending_deltas.delta + excluded.delta;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_stage_review_days_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  txid bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM old_rows) THEN
    RETURN NULL;
  END IF;
  WITH zones AS MATERIALIZED (
    SELECT u.user_id, coalesce(p.time_zone, 'Asia/Shanghai') AS zone
    FROM (SELECT DISTINCT user_id FROM old_rows) u
    LEFT JOIN preferences p ON p.user_id = u.user_id
  ), pending AS (
    INSERT INTO review_day_pending(transaction_id, user_id, observed_zone)
    SELECT txid, z.user_id, z.zone
    FROM zones z
    ON CONFLICT (transaction_id, user_id) DO UPDATE
      SET observed_zone = CASE
        WHEN review_day_pending.observed_zone = excluded.observed_zone
        THEN review_day_pending.observed_zone
        ELSE ''
      END
  )
  INSERT INTO review_day_pending_deltas(transaction_id, user_id, local_day, delta)
  SELECT txid, o.user_id, shiyi_review_local_day(o.created_at, z.zone), (-count(*))::integer
  FROM old_rows o
  JOIN zones z ON z.user_id = o.user_id
  GROUP BY 2, 3
  ON CONFLICT (transaction_id, user_id, local_day) DO UPDATE
    SET delta = review_day_pending_deltas.delta + excluded.delta;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_stage_review_days_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  txid bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM old_rows o
    FULL JOIN new_rows n ON n.id = o.id
    WHERE o.id IS NULL
       OR n.id IS NULL
       OR o.user_id IS DISTINCT FROM n.user_id
       OR o.created_at IS DISTINCT FROM n.created_at
  ) THEN
    RETURN NULL;
  END IF;
  WITH touched AS MATERIALIZED (
    SELECT user_id FROM old_rows
    UNION
    SELECT user_id FROM new_rows
  ), zones AS MATERIALIZED (
    SELECT t.user_id, coalesce(p.time_zone, 'Asia/Shanghai') AS zone
    FROM touched t
    LEFT JOIN preferences p ON p.user_id = t.user_id
  ), pending AS (
    INSERT INTO review_day_pending(transaction_id, user_id, observed_zone)
    SELECT txid, z.user_id, z.zone
    FROM zones z
    ON CONFLICT (transaction_id, user_id) DO UPDATE
      SET observed_zone = CASE
        WHEN review_day_pending.observed_zone = excluded.observed_zone
        THEN review_day_pending.observed_zone
        ELSE ''
      END
  ), changes AS (
    SELECT o.user_id, shiyi_review_local_day(o.created_at, z.zone) AS local_day, -1 AS delta
    FROM old_rows o
    JOIN zones z ON z.user_id = o.user_id
    UNION ALL
    SELECT n.user_id, shiyi_review_local_day(n.created_at, z.zone), 1 AS delta
    FROM new_rows n
    JOIN zones z ON z.user_id = n.user_id
  )
  INSERT INTO review_day_pending_deltas(transaction_id, user_id, local_day, delta)
  SELECT txid, c.user_id, c.local_day, sum(c.delta)::integer
  FROM changes c
  GROUP BY 2, 3
  HAVING sum(c.delta) <> 0
  ON CONFLICT (transaction_id, user_id, local_day) DO UPDATE
    SET delta = review_day_pending_deltas.delta + excluded.delta;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_flush_review_days() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  txid bigint := pg_current_xact_id()::text::bigint;
  rec record;
  current_zone text;
BEGIN
  FOR rec IN
    SELECT user_id, observed_zone
    FROM review_day_pending
    WHERE transaction_id = txid
    ORDER BY user_id ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(rec.user_id, 1936222578));
    IF EXISTS (
      SELECT 1 FROM review_day_rebuilds
      WHERE user_id = rec.user_id AND transaction_id = txid
    ) THEN
      CONTINUE;
    END IF;
    SELECT coalesce(time_zone, 'Asia/Shanghai') INTO current_zone
    FROM preferences WHERE user_id = rec.user_id;
    current_zone := coalesce(current_zone, 'Asia/Shanghai');
    IF current_zone = rec.observed_zone THEN
      INSERT INTO review_day_counts(user_id, local_day, event_count)
      SELECT user_id, local_day, delta
      FROM review_day_pending_deltas
      WHERE transaction_id = txid AND user_id = rec.user_id AND delta <> 0
      ORDER BY local_day
      ON CONFLICT (user_id, local_day) DO UPDATE
        SET event_count = review_day_counts.event_count + excluded.event_count;
      DELETE FROM review_day_counts c
      USING review_day_pending_deltas d
      WHERE d.transaction_id = txid
        AND d.user_id = rec.user_id
        AND d.delta < 0
        AND c.user_id = d.user_id
        AND c.local_day = d.local_day
        AND c.event_count <= 0;
    ELSE
      DELETE FROM review_day_counts WHERE user_id = rec.user_id;
      INSERT INTO review_day_counts(user_id, local_day, event_count)
      SELECT rec.user_id, shiyi_review_local_day(created_at, current_zone), count(*)::int
      FROM review_events WHERE user_id = rec.user_id GROUP BY 2;
      INSERT INTO review_day_rebuilds(user_id, transaction_id)
      VALUES (rec.user_id, txid)
      ON CONFLICT (user_id) DO UPDATE SET transaction_id = excluded.transaction_id;
    END IF;
  END LOOP;
  DELETE FROM review_day_pending_deltas WHERE transaction_id = txid;
  DELETE FROM review_day_pending WHERE transaction_id = txid;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shiyi_review_days_insert
  AFTER INSERT ON review_events
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION shiyi_stage_review_days_insert();
--> statement-breakpoint
CREATE TRIGGER shiyi_review_days_delete
  AFTER DELETE ON review_events
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION shiyi_stage_review_days_delete();
--> statement-breakpoint
CREATE TRIGGER shiyi_review_days_update
  AFTER UPDATE ON review_events
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION shiyi_stage_review_days_update();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER shiyi_review_days_flush
  AFTER INSERT ON review_day_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shiyi_flush_review_days();

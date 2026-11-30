CREATE FUNCTION shiyi_record_favorite_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT OLD.favorite THEN RETURN NULL; END IF;
    INSERT INTO workspace_changes(user_id, transaction_id, kind, record_id)
    VALUES (OLD.user_id, pg_current_xact_id()::text::bigint, 'favorite', OLD.question_id)
    ON CONFLICT DO NOTHING;
  ELSE
    IF TG_OP = 'INSERT' AND NOT NEW.favorite THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND OLD.favorite = NEW.favorite THEN RETURN NULL; END IF;
    INSERT INTO workspace_changes(user_id, transaction_id, kind, record_id)
    VALUES (NEW.user_id, pg_current_xact_id()::text::bigint, 'favorite', NEW.question_id)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shiyi_favorite_change
  AFTER INSERT OR UPDATE OF favorite OR DELETE ON study_cards
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_favorite_change();

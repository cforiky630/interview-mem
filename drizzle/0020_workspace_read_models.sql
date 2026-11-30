CREATE FUNCTION shiyi_trim(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF');
$$;
--> statement-breakpoint
CREATE FUNCTION shiyi_answer_digest(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT encode(sha256(convert_to(value, 'UTF8')), 'hex');
$$;
--> statement-breakpoint
ALTER TABLE questions
  ADD COLUMN has_answer boolean GENERATED ALWAYS AS (shiyi_trim(answer) <> '') STORED NOT NULL,
  ADD COLUMN answer_digest text GENERATED ALWAYS AS (shiyi_answer_digest(answer)) STORED NOT NULL;
--> statement-breakpoint
ALTER TABLE deck_releases ADD COLUMN question_summaries jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
CREATE FUNCTION shiyi_release_questions(items jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_agg(
    (item - 'answer' - 'validation') || jsonb_build_object(
      'answer', '',
      'hasAnswer', shiyi_trim(coalesce(item->>'answer', '')) <> '',
      'answerDigest', shiyi_answer_digest(coalesce(item->>'answer', '')),
      'frontmatter', CASE WHEN left(item->>'answer', 3) = '---'
        OR left(item->>'answer', 4) = chr(65279) || '---'
        THEN (regexp_match(item->>'answer',
          '^(' || chr(65279) || E'?---\\r?\\n.*?\\r?\\n---(?:\\r?\\n|$))', 's'))[1]
        ELSE NULL END
    ) ORDER BY ordinal
  ), '[]'::jsonb)
  FROM jsonb_array_elements(items) WITH ORDINALITY AS questions(item, ordinal);
$$;
--> statement-breakpoint
UPDATE deck_releases SET question_summaries = shiyi_release_questions(questions);
--> statement-breakpoint
CREATE INDEX release_question_summaries_gin_idx ON deck_releases USING gin (question_summaries jsonb_path_ops);
--> statement-breakpoint
CREATE FUNCTION shiyi_project_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.question_summaries := shiyi_release_questions(NEW.questions);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shiyi_release_projection BEFORE INSERT OR UPDATE OF questions ON deck_releases
  FOR EACH ROW EXECUTE FUNCTION shiyi_project_release();
--> statement-breakpoint
CREATE TABLE publication_question_ids (
  deck_id text NOT NULL REFERENCES decks(id),
  owner_id text NOT NULL,
  source_id text NOT NULL,
  question_id text NOT NULL,
  version integer NOT NULL,
  PRIMARY KEY (deck_id, source_id)
);
--> statement-breakpoint
CREATE INDEX publication_source_owner_idx ON publication_question_ids(owner_id, source_id);
--> statement-breakpoint
INSERT INTO publication_question_ids(deck_id, owner_id, source_id, question_id, version)
SELECT DISTINCT ON (r.deck_id, coalesce(q.item->>'sourceQuestionId', q.item->>'id'))
  r.deck_id, d.owner_id, coalesce(q.item->>'sourceQuestionId', q.item->>'id'), q.item->>'id', r.version
FROM deck_releases r JOIN decks d ON d.id = r.deck_id
CROSS JOIN LATERAL jsonb_array_elements(r.question_summaries) WITH ORDINALITY AS q(item, ordinal)
WHERE q.item->>'id' IS NOT NULL
ORDER BY r.deck_id, coalesce(q.item->>'sourceQuestionId', q.item->>'id'), r.version DESC, ordinal;
--> statement-breakpoint
CREATE FUNCTION shiyi_record_publication_ids() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO publication_question_ids(deck_id, owner_id, source_id, question_id, version)
  SELECT DISTINCT ON (coalesce(q.item->>'sourceQuestionId', q.item->>'id'))
    NEW.deck_id, d.owner_id, coalesce(q.item->>'sourceQuestionId', q.item->>'id'), q.item->>'id', NEW.version
  FROM decks d
  CROSS JOIN LATERAL jsonb_array_elements(NEW.question_summaries) WITH ORDINALITY AS q(item, ordinal)
  WHERE d.id = NEW.deck_id AND q.item->>'id' IS NOT NULL
  ORDER BY coalesce(q.item->>'sourceQuestionId', q.item->>'id'), ordinal
  ON CONFLICT (deck_id, source_id) DO UPDATE
    SET question_id = excluded.question_id, version = excluded.version
    WHERE excluded.version >= publication_question_ids.version;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shiyi_publication_ids AFTER INSERT ON deck_releases
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_publication_ids();
--> statement-breakpoint
CREATE TABLE workspace_changes (
  user_id text NOT NULL,
  transaction_id bigint NOT NULL,
  kind text NOT NULL,
  record_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, transaction_id, kind, record_id)
);
--> statement-breakpoint
CREATE INDEX workspace_changes_cleanup_idx ON workspace_changes(recorded_at);
--> statement-breakpoint
-- Transaction IDs are interpreted against an MVCC snapshot at read time. Writes in
-- flight when a client obtained its cursor remain eligible after they commit.
CREATE FUNCTION shiyi_record_workspace_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data record;
  account text;
  key text := '';
  previous_folder text;
  domain text := TG_ARGV[0];
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  CASE TG_TABLE_NAME
    WHEN 'questions' THEN
      -- Publication aliases are not owned workspace rows.
      IF TG_OP = 'INSERT' AND NEW.purged_at IS NOT NULL THEN RETURN NULL; END IF;
      account := row_data.owner_id; key := row_data.id;
      IF TG_OP = 'DELETE' THEN
        previous_folder := OLD.deck_id;
      ELSIF TG_OP = 'UPDATE' AND OLD.deck_id IS DISTINCT FROM NEW.deck_id THEN
        previous_folder := OLD.deck_id;
      END IF;
    WHEN 'decks' THEN account := row_data.owner_id; key := row_data.id;
    WHEN 'study_cards' THEN account := row_data.user_id; key := row_data.question_id;
    WHEN 'review_events' THEN account := row_data.user_id; key := row_data.question_id;
    WHEN 'concepts' THEN account := row_data.user_id; key := row_data.id;
    WHEN 'concept_folders' THEN account := row_data.user_id; key := row_data.id;
    WHEN 'author_subscriptions' THEN account := row_data.follower_id;
    WHEN 'users' THEN account := row_data.id;
    ELSE account := row_data.user_id;
  END CASE;
  INSERT INTO workspace_changes(user_id, transaction_id, kind, record_id)
  VALUES (account, pg_current_xact_id()::text::bigint, domain, key)
  ON CONFLICT DO NOTHING;
  IF previous_folder IS NOT NULL THEN
    INSERT INTO workspace_changes(user_id, transaction_id, kind, record_id)
    VALUES (account, pg_current_xact_id()::text::bigint, 'previous_folder', previous_folder)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shiyi_question_change AFTER INSERT OR UPDATE OR DELETE ON questions
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('question');
--> statement-breakpoint
CREATE TRIGGER shiyi_card_change AFTER INSERT OR UPDATE OR DELETE ON study_cards
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('card');
--> statement-breakpoint
CREATE TRIGGER shiyi_review_change AFTER INSERT OR UPDATE OR DELETE ON review_events
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('history');
--> statement-breakpoint
CREATE TRIGGER shiyi_deck_change AFTER INSERT OR UPDATE OR DELETE ON decks
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('layout');
--> statement-breakpoint
CREATE TRIGGER shiyi_subscription_change AFTER INSERT OR UPDATE OR DELETE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('layout');
--> statement-breakpoint
CREATE TRIGGER shiyi_follow_change AFTER INSERT OR UPDATE OR DELETE ON author_subscriptions
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('layout');
--> statement-breakpoint
CREATE TRIGGER shiyi_concept_change AFTER INSERT OR UPDATE OR DELETE ON concepts
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('concept');
--> statement-breakpoint
CREATE TRIGGER shiyi_concept_folder_change AFTER INSERT OR UPDATE OR DELETE ON concept_folders
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('concept');
--> statement-breakpoint
CREATE TRIGGER shiyi_credential_change AFTER INSERT OR UPDATE OR DELETE ON ai_credentials
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('settings');
--> statement-breakpoint
CREATE TRIGGER shiyi_preferences_change
  AFTER INSERT OR UPDATE OF daily_goal, daily_new_limit, theme, time_zone, onboarded OR DELETE ON preferences
  FOR EACH ROW EXECUTE FUNCTION shiyi_record_workspace_change('settings');
--> statement-breakpoint
CREATE TRIGGER shiyi_profile_change AFTER UPDATE OF name, email ON users
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.email IS DISTINCT FROM NEW.email)
  EXECUTE FUNCTION shiyi_record_workspace_change('settings');

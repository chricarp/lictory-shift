CREATE FUNCTION refuse_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The audit log is append-only.';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_entry_append_only BEFORE UPDATE OR DELETE ON "audit_entry" FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE FUNCTION search_words(value text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsvector('simple', regexp_replace(value, '[^[:alnum:]]+', ' ', 'g'))
$$;
--> statement-breakpoint
CREATE INDEX job_words ON job USING gin(search_words(title || ' ' || task || ' ' || branch));
--> statement-breakpoint
CREATE INDEX change_words ON change USING gin(search_words(files::text));
--> statement-breakpoint
CREATE FUNCTION mark_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF TG_TABLE_NAME = 'job' THEN NEW.state_since := now();
    ELSIF NEW.state = 'merged' THEN NEW.merged_at := now();
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER mark_job BEFORE UPDATE OF state ON job FOR EACH ROW EXECUTE FUNCTION mark_transition();
--> statement-breakpoint
CREATE TRIGGER mark_merge BEFORE UPDATE OF state ON change FOR EACH ROW EXECUTE FUNCTION mark_transition();
--> statement-breakpoint
CREATE UNIQUE INDEX usage_dimensions ON usage_total (organization_id,day,project_id,profile_id,requested_by,model) NULLS NOT DISTINCT;
--> statement-breakpoint
-- Retention deletes individual calls, never their historical totals. Harness corrections
-- replace one subtotal, so subtract the old contribution before adding the new one.
CREATE FUNCTION total_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item usage_record;
  sign int;
BEGIN
  FOR sign IN SELECT unnest(CASE WHEN TG_OP='UPDATE' THEN ARRAY[-1,1] ELSE ARRAY[1] END) LOOP
    IF sign=-1 THEN item := OLD; ELSE item := NEW; END IF;
    INSERT INTO usage_total AS t
    SELECT item.organization_id,item.project_id,(item.created_at AT TIME ZONE 'utc')::date,
      j.profile_id,j.requested_by,item.model,sign*item.input_tokens,sign*item.cached_input_tokens,
      sign*item.cache_write_tokens,sign*item.output_tokens,sign*coalesce(item.cost_micro_usd,0),
      sign,sign*(item.cost_micro_usd IS NULL)::int,sign*item.estimated::int
    FROM job j WHERE j.organization_id=item.organization_id AND j.id=item.job_id
    ON CONFLICT (organization_id,day,project_id,profile_id,requested_by,model) DO UPDATE SET
      input_tokens=t.input_tokens+excluded.input_tokens,cached_input_tokens=t.cached_input_tokens+excluded.cached_input_tokens,
      cache_write_tokens=t.cache_write_tokens+excluded.cache_write_tokens,output_tokens=t.output_tokens+excluded.output_tokens,
      cost_micro_usd=t.cost_micro_usd+excluded.cost_micro_usd,calls=t.calls+excluded.calls,
      unpriced=t.unpriced+excluded.unpriced,estimated=t.estimated+excluded.estimated;
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER total_usage AFTER INSERT OR UPDATE ON usage_record FOR EACH ROW EXECUTE FUNCTION total_usage();

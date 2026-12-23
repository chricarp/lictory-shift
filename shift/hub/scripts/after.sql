CREATE FUNCTION refuse_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The one change allowed: names go when a person who left asks for it.
    IF to_jsonb(NEW) = to_jsonb(OLD) || '{"names": null}' THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'The audit log is append-only.';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_entry_append_only BEFORE UPDATE OR DELETE ON "audit_entry" FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_entry_keep BEFORE TRUNCATE ON "audit_entry" FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_seal_append_only BEFORE UPDATE OR DELETE ON "audit_seal" FOR EACH ROW EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE TRIGGER audit_seal_keep BEFORE TRUNCATE ON "audit_seal" FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_change();
--> statement-breakpoint
CREATE FUNCTION audit_names_digest(names jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(names::text, 'UTF8')), 'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION salt_audit_names() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Salted, so nobody can guess an erased name from its digest.
  NEW.names := coalesce(NEW.names, '{}') || jsonb_build_object('salt', gen_random_uuid());
  NEW.names_digest := audit_names_digest(NEW.names);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_entry_names BEFORE INSERT ON "audit_entry" FOR EACH ROW EXECUTE FUNCTION salt_audit_names();
--> statement-breakpoint
CREATE FUNCTION audit_hash(e audit_entry, previous text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(previous || jsonb_build_object(
    'id', e.id, 'organization', e.organization_id, 'actor', e.actor, 'action', e.action, 'target', e.target,
    'outcome', e.outcome, 'data', e.data, 'names', e.names_digest, 'at', extract(epoch FROM e.created_at)
  )::text, 'UTF8')), 'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION seal_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last audit_seal;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('audit'), hashtext(NEW.organization_id));
  SELECT * INTO last FROM audit_seal WHERE organization_id = NEW.organization_id ORDER BY seq DESC LIMIT 1;
  INSERT INTO audit_seal (organization_id, seq, entry_id, hash)
    VALUES (NEW.organization_id, coalesce(last.seq, 0) + 1, NEW.id, audit_hash(NEW, coalesce(last.hash, '')));
  RETURN NULL;
END $$;
--> statement-breakpoint
-- At commit, so the chain has the order of commits and nothing waits for its lock while it holds a job.
CREATE CONSTRAINT TRIGGER audit_entry_seal AFTER INSERT ON "audit_entry" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION seal_audit();
--> statement-breakpoint
CREATE FUNCTION search_words(value text) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT to_tsvector('simple', regexp_replace(value, '[^[:alnum:]]+', ' ', 'g'))
$$;
--> statement-breakpoint
CREATE INDEX job_words ON job USING gin(search_words(title || ' ' || task || ' ' || branch));
--> statement-breakpoint
CREATE INDEX change_words ON change USING gin(search_words(files::text));
--> statement-breakpoint
-- Checkpoints can be the only copy of a change. Never index the patch text.
CREATE FUNCTION changed_paths(files jsonb) RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT public.search_words((jsonb_path_query_array(files, '$[*].path') || jsonb_path_query_array(files, '$[*].previousPath'))::text)
$$;
--> statement-breakpoint
CREATE INDEX job_change_words ON job_change USING gin(changed_paths(files));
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
      j.profile_id,coalesce(j.requested_by,'lictory:'||(j.requester->>'id')),item.model,sign*item.input_tokens,sign*item.cached_input_tokens,
      sign*item.cache_write_tokens,sign*item.output_tokens,sign*coalesce(item.cost_micro_usd,0),
      sign,sign*(item.cost_micro_usd IS NULL)::int,sign*item.estimated::int,sign*item.unpriced_micro_usd
    FROM job j WHERE j.organization_id=item.organization_id AND j.id=item.job_id
    ON CONFLICT (organization_id,day,project_id,profile_id,requested_by,model) DO UPDATE SET
      input_tokens=t.input_tokens+excluded.input_tokens,cached_input_tokens=t.cached_input_tokens+excluded.cached_input_tokens,
      cache_write_tokens=t.cache_write_tokens+excluded.cache_write_tokens,output_tokens=t.output_tokens+excluded.output_tokens,
      cost_micro_usd=t.cost_micro_usd+excluded.cost_micro_usd,calls=t.calls+excluded.calls,
      unpriced=t.unpriced+excluded.unpriced,estimated=t.estimated+excluded.estimated,
      unpriced_micro_usd=t.unpriced_micro_usd+excluded.unpriced_micro_usd;
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER total_usage AFTER INSERT OR UPDATE ON usage_record FOR EACH ROW EXECUTE FUNCTION total_usage();

-- One-time setup as the Prisma table owner. Run after email_inbound_pending.
-- The new login cannot authenticate until its password is set separately.
BEGIN;
CREATE ROLE email_receiver LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE SCHEMA inbound_private;
REVOKE ALL ON SCHEMA inbound_private FROM PUBLIC;
GRANT USAGE ON SCHEMA inbound_private TO email_receiver;

-- Mirrors emailInboundPendingRepository.quarantine. No dynamic SQL, caller-selected
-- tenant, message content, or access to other application operations.
CREATE FUNCTION inbound_private.enqueue(k text, ref text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE prior text;
BEGIN
  IF k IS NULL OR k !~ '^resend:[A-Za-z0-9_.-]{1,200}$'
     OR ref IS NULL OR length(ref) > 256 OR ref !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'Invalid notification';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('email-inbound-quarantine', 0));
  IF EXISTS (SELECT 1 FROM public.email_webhook_events WHERE "replayKey" = k) THEN
    RETURN 'duplicate';
  END IF;
  SELECT status::text INTO prior FROM public.email_inbound_pending WHERE "replayKey" = k;
  IF FOUND THEN
    RETURN CASE prior WHEN 'PENDING' THEN 'quarantined'
                      WHEN 'RECONCILED' THEN 'duplicate' ELSE 'ignored' END;
  END IF;
  IF (SELECT count(*) FROM public.email_inbound_pending WHERE status = 'PENDING') >= 5000 THEN
    RETURN 'full';
  END IF;
  INSERT INTO public.email_inbound_pending (id, "replayKey", "providerRef", reason)
    VALUES (gen_random_uuid(), k, ref, 'inbound_not_verified');
  RETURN 'quarantined';
END;
$$;
REVOKE ALL ON FUNCTION inbound_private.enqueue(text,text) FROM PUBLIC;
-- Supabase can add explicit grants through default privileges.
DO $$
DECLARE client_role text;
BEGIN
  FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA inbound_private FROM %I', client_role);
    EXECUTE format('REVOKE ALL ON FUNCTION inbound_private.enqueue(text,text) FROM %I', client_role);
  END LOOP;
END;
$$;
GRANT EXECUTE ON FUNCTION inbound_private.enqueue(text,text) TO email_receiver;
COMMIT;

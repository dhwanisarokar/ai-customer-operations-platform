-- Install once after resend-receiver.sql. Bind a mailbox as the owner in a
-- separate statement. The receiver can neither read nor edit that binding.
BEGIN;
CREATE TABLE inbound_private.review_route (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  recipient text NOT NULL CHECK (recipient = lower(recipient) AND recipient LIKE '%@%'),
  org uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE
);
ALTER TABLE inbound_private.review_route ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON inbound_private.review_route FROM PUBLIC, email_receiver;

CREATE FUNCTION inbound_private.review(k text, ref text, payload jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
  mailbox text;
  msg public.email_held_messages%ROWTYPE;
  decision public."EmailEventOutcome" := 'IGNORED';
  code text := payload->>'ignore';
  provider_id text := 'resend:' || ref;
  since timestamp := timezone('UTC', now()) - interval '1 hour';
BEGIN
  -- Only a durable notification with the exact key and provider reference can finish.
  PERFORM 1 FROM public.email_inbound_pending
    WHERE "replayKey" = k AND "providerRef" = ref AND status = 'PENDING'
      AND "leasedUntil" IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.email_webhook_events WHERE "replayKey" = k) THEN
      RETURN 'duplicate';
    END IF;
    RAISE EXCEPTION 'Notification not available';
  END IF;
  SELECT org, recipient INTO STRICT target, mailbox FROM inbound_private.review_route;
  IF code IS NOT NULL THEN
    IF code NOT IN ('invalid_sender','automated','loop','ambiguous_recipient','unknown_recipient',
      'malformed_message','fetch_unroutable','fetch_malformed','fetch_too_large','fetch_rejected','fetch_over_quota') THEN
      RAISE EXCEPTION 'Unexpected review outcome';
    END IF;
  ELSIF payload->>'recipient' IS DISTINCT FROM mailbox THEN
    code := 'unknown_recipient';
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('email-inbound:' || target::text, 0));
    -- A future settings change must never redirect this single-mailbox receiver.
    IF EXISTS (SELECT 1 FROM public.email_settings WHERE
      ("supportAddress" = mailbox OR "organizationId" = target)
      AND ("organizationId" <> target OR "supportAddress" <> mailbox OR NOT enabled OR status <> 'ACTIVE')) THEN
      RAISE EXCEPTION 'Mailbox configuration conflict';
    END IF;
    IF payload->>'providerMessageId' IS DISTINCT FROM provider_id OR
       octet_length(payload::text) > 262144 THEN RAISE EXCEPTION 'Invalid message'; END IF;
    SELECT * INTO msg FROM jsonb_populate_record(NULL::public.email_held_messages, payload);
    IF length(msg.body) > 10000 OR length(msg.subject) > 500 OR length(msg."fromAddress") > 320
       OR jsonb_array_length(msg.attachments) > 50 OR msg.spf IS DISTINCT FROM 'none'
       OR msg.dkim IS DISTINCT FROM 'none' THEN RAISE EXCEPTION 'Unexpected metadata'; END IF;
    IF EXISTS (SELECT 1 FROM public.email_held_messages WHERE "organizationId"=target AND "providerMessageId"=provider_id)
       OR EXISTS (SELECT 1 FROM public.email_messages WHERE "organizationId"=target AND "providerMessageId"=provider_id) THEN
      decision := 'DUPLICATE';
    ELSIF (SELECT count(*) FROM public.email_held_messages WHERE "organizationId"=target AND "resolvedAt" IS NULL) >= 200
      OR (SELECT count(*) FROM public.email_held_messages WHERE "organizationId"=target AND "resolvedAt" IS NULL AND reason='UNAUTHENTICATED_SENDER') >= 100
      OR (SELECT count(*) FROM public.email_held_messages WHERE "organizationId"=target AND "createdAt">=since) >= 500
      OR (SELECT count(*) FROM public.email_held_messages WHERE "organizationId"=target AND "createdAt">=since AND "fromAddress"=msg."fromAddress") >= 20 THEN
      RETURN 'full';
    ELSE
      INSERT INTO public.email_held_messages
        (id,"organizationId",reason,"providerMessageId","rfcMessageId","inReplyTo","references",
         "fromAddress","fromName","toAddresses","ccAddresses",subject,body,spf,dkim,"authDetail",attachments,"receivedAt")
      VALUES (gen_random_uuid(),target,'UNAUTHENTICATED_SENDER',provider_id,msg."rfcMessageId",msg."inReplyTo",msg."references",
        msg."fromAddress",msg."fromName",msg."toAddresses",msg."ccAddresses",msg.subject,msg.body,'none','none',
        msg."authDetail",msg.attachments,msg."receivedAt");
      decision := 'HELD';
      code := 'unauthenticated_sender';
    END IF;
  END IF;
  INSERT INTO public.email_webhook_events (id,"replayKey",outcome,reason)
    VALUES (gen_random_uuid(), k, decision, code);
  UPDATE public.email_inbound_pending SET status='RECONCILED', reason=lower(decision::text),
    attempts=attempts+1, "resolvedAt"=timezone('UTC',now()) WHERE "replayKey"=k;
  RETURN lower(decision::text);
END;
$$;
REVOKE ALL ON FUNCTION inbound_private.review(text,text,jsonb) FROM PUBLIC;
DO $$
DECLARE client_role text;
BEGIN
  FOR client_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON inbound_private.review_route FROM %I', client_role);
    EXECUTE format('REVOKE ALL ON FUNCTION inbound_private.review(text,text,jsonb) FROM %I', client_role);
  END LOOP;
END;
$$;
GRANT EXECUTE ON FUNCTION inbound_private.review(text,text,jsonb) TO email_receiver;
COMMIT;

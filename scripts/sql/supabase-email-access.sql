-- Supabase only. Application queries run through Prisma as the owner.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'email_delivery_events','email_held_audits','email_held_messages',
    'email_inbound_pending','email_messages','email_settings',
    'email_suppression_audits','email_suppressions','email_webhook_events'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END;
$$;
COMMIT;

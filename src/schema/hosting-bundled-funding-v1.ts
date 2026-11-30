/** Generic paid-product allowances: app catalogues stay outside NStack; only immutable financial binding lives here. */
export const hostingBundledFundingV1Sql = `
CREATE SEQUENCE IF NOT EXISTS hosting_bundle_reconcile_seq;
CREATE TABLE IF NOT EXISTS hosting_bundle_orders (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), account_id UUID NOT NULL REFERENCES hosting_accounts(id),
 issuer_npub TEXT NOT NULL, enrollment_ref TEXT NOT NULL, offer_version TEXT NOT NULL,
 provider_account TEXT NOT NULL, terms JSONB NOT NULL, terms_sha256 TEXT NOT NULL,
 idempotency_key TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 last_reconcile_seq BIGINT NOT NULL DEFAULT 0,
 UNIQUE(issuer_npub,enrollment_ref), UNIQUE(account_id,idempotency_key)
);
CREATE OR REPLACE FUNCTION hosting_bundle_order_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR (to_jsonb(NEW)-'last_reconcile_seq') IS DISTINCT FROM (to_jsonb(OLD)-'last_reconcile_seq')
   OR NEW.last_reconcile_seq<OLD.last_reconcile_seq THEN RAISE EXCEPTION 'bundle financial binding is immutable'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hosting_bundle_order_frozen ON hosting_bundle_orders;
CREATE TRIGGER hosting_bundle_order_frozen BEFORE UPDATE OR DELETE ON hosting_bundle_orders FOR EACH ROW EXECUTE FUNCTION hosting_bundle_order_frozen();
CREATE TABLE IF NOT EXISTS hosting_bundle_payments (
 order_id UUID PRIMARY KEY REFERENCES hosting_bundle_orders(id),
 provider_account TEXT NOT NULL, payment_ref TEXT NOT NULL, session_id TEXT NOT NULL,
 settlement_id UUID NOT NULL UNIQUE REFERENCES hosting_funding_settlements(id),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(provider_account,payment_ref), UNIQUE(provider_account,session_id)
);
DROP TRIGGER IF EXISTS hosting_bundle_payments_immutable ON hosting_bundle_payments;
CREATE TRIGGER hosting_bundle_payments_immutable BEFORE UPDATE OR DELETE ON hosting_bundle_payments FOR EACH ROW EXECUTE FUNCTION hosting_funding_append_only();
`;

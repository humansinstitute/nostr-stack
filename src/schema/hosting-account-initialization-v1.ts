export const hostingAccountInitializationV1Sql = `
CREATE TABLE IF NOT EXISTS hosting_account_initializations (
 actor_npub TEXT NOT NULL, idempotency_key TEXT NOT NULL,
 request_sha256 TEXT NOT NULL, result JSONB NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(actor_npub,idempotency_key)
);
DROP TRIGGER IF EXISTS hosting_account_initializations_immutable ON hosting_account_initializations;
CREATE TRIGGER hosting_account_initializations_immutable BEFORE UPDATE OR DELETE ON hosting_account_initializations
 FOR EACH ROW EXECUTE FUNCTION hosting_funding_append_only();
`;

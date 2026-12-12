CREATE TABLE IF NOT EXISTS account_private_records (
  owner_npub text NOT NULL,
  namespace text NOT NULL,
  key text COLLATE "C" NOT NULL,
  ciphertext text NOT NULL CHECK (length(ciphertext) BETWEEN 132 AND 87472),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_npub, namespace, key)
);

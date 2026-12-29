-- Ensure token_hash lookup index exists on databases migrated before it was added to 003.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sandboxes_token_hash ON sandboxes (token_hash);

-- Allow the same verified bot token to be associated with more than one account/destination.
-- Credentials remain encrypted per record; publish authorization is enforced by the destination and role checks.
DROP INDEX IF EXISTS idx_social_token_fingerprint;

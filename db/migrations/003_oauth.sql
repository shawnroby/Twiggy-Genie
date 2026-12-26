-- Lets a user connect an assistant such as Claude by signing in, instead of copying a token.

-- Apps that registered themselves. Apps identified by a web address are not stored.
CREATE TABLE oauth_clients (
  id            text PRIMARY KEY,
  -- Chosen by the app, so untrusted.
  name          text NOT NULL,
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) > 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One row each time a user allows an app. Revoking it ends every token that came from it.
CREATE TABLE oauth_grants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- An oauth_clients id, or the web address of the app's own description.
  client_id  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX oauth_grants_user_idx ON oauth_grants (user_id);

-- Codes and refresh tokens are stored only as SHA-256, like the tokens in api_tokens.
CREATE TABLE oauth_codes (
  code_hash      bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  grant_id       uuid NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);

CREATE INDEX oauth_codes_grant_idx ON oauth_codes (grant_id);

CREATE TABLE oauth_refresh_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  grant_id   uuid NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

CREATE INDEX oauth_refresh_tokens_grant_idx ON oauth_refresh_tokens (grant_id);

-- Set on tokens that belong to a connected app. They work on /mcp only.
ALTER TABLE api_tokens ADD COLUMN grant_id uuid REFERENCES oauth_grants (id) ON DELETE CASCADE;

CREATE INDEX api_tokens_grant_idx ON api_tokens (grant_id);

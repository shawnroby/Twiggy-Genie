-- Saves Genie's conversations, so a page refresh loses nothing and the model sees what was said before.

CREATE TABLE genie_conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- A conversation stays with the model that started it, because models can't read each other's saved reasoning.
  model      text NOT NULL,
  -- What the user's next "yes" would do. Null when nothing waits for one.
  pending    jsonb,
  -- Set while a reply is being written, so two messages can't be answered at once. The time frees it after a crash.
  busy_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX genie_conversations_user_idx ON genie_conversations (user_id, updated_at DESC);

-- Everything that happened, in order. Rows are only ever added.
CREATE TABLE genie_items (
  conversation_id uuid NOT NULL REFERENCES genie_conversations (id) ON DELETE CASCADE,
  position        integer NOT NULL,
  item            jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, position)
);

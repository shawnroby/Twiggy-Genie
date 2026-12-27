-- Limits the user stated in a chat, such as "no peanuts" or "under 300". Code applies them, so the model can't forget them.
ALTER TABLE genie_conversations ADD COLUMN limits jsonb NOT NULL DEFAULT '{}';

-- For counting how many messages Genie has answered today.
CREATE INDEX genie_items_messages_idx ON genie_items (created_at) WHERE item->>'type' = 'user';

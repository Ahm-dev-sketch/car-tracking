ALTER TABLE fleet_chat_messages ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'DRIVER_USER';
UPDATE fleet_chat_messages SET scope = 'ADMIN_USER' WHERE sender_role = 'ADMIN' AND scope = 'DRIVER_USER';

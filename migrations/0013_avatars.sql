ALTER TABLE accounts ADD COLUMN avatar_id smallint CHECK (avatar_id BETWEEN 1 AND 12);
ALTER TABLE wallets ADD COLUMN avatar_id smallint CHECK (avatar_id BETWEEN 1 AND 12);

ALTER TABLE accounts ALTER COLUMN avatar_id SET DEFAULT (1 + floor(random() * 12));
ALTER TABLE wallets ALTER COLUMN avatar_id SET DEFAULT (1 + floor(random() * 12));

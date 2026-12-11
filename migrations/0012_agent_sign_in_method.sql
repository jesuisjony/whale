ALTER TABLE agents ADD COLUMN sign_in_method text;

UPDATE agents a
SET sign_in_method = CASE
  WHEN a.oauth_client_id IS NULL THEN 'api_key'
  WHEN EXISTS (SELECT 1 FROM oauth_clients c WHERE c.id = a.oauth_client_id AND c.kind = 'device') THEN 'device_code'
  ELSE 'oauth'
END
WHERE a.sign_in_method IS NULL;

ALTER TABLE agents ALTER COLUMN sign_in_method SET DEFAULT 'api_key';
ALTER TABLE agents ALTER COLUMN sign_in_method SET NOT NULL;
ALTER TABLE agents ADD CONSTRAINT agents_sign_in_method_check
  CHECK (sign_in_method IN ('api_key', 'oauth', 'device_code'));
ALTER TABLE agents ADD CONSTRAINT agents_sign_in_method_oauth_check
  CHECK ((sign_in_method = 'api_key') = (oauth_client_id IS NULL));

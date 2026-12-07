-- name: GetSettings :one
SELECT group_key, data, version, updated_at FROM settings WHERE group_key = @group_key;

-- name: ListSettings :many
SELECT group_key, data, version, updated_at FROM settings;

-- name: LockSettings :one
-- 先保证行存在再加锁，首次保存与并发保存走同一条路径。
INSERT INTO settings (group_key) VALUES (@group_key)
ON CONFLICT (group_key) DO UPDATE SET group_key = EXCLUDED.group_key
RETURNING group_key, data, version, updated_at;

-- name: SaveSettings :one
UPDATE settings SET data = @data, version = version + 1, updated_at = now()
WHERE group_key = @group_key AND version = @version
RETURNING version;

-- name: GetActiveGatewayCredential :one
SELECT id, channel, origin, token_enc, active, created_at FROM gateway_credentials
WHERE channel = @channel AND active;

-- name: GetGatewayCredential :one
SELECT id, channel, origin, token_enc, active, created_at FROM gateway_credentials WHERE id = @id;

-- name: DeactivateGatewayCredentials :exec
UPDATE gateway_credentials SET active = false WHERE channel = @channel AND active;

-- name: InsertGatewayCredential :one
INSERT INTO gateway_credentials (channel, origin, token_enc) VALUES (@channel, @origin, @token_enc)
RETURNING id;

-- name: InsertAuditLog :exec
INSERT INTO audit_logs (actor_admin_id, actor_name, action, detail, ip)
VALUES (sqlc.narg(actor_admin_id), @actor_name, @action, sqlc.narg(detail), sqlc.narg(ip));

-- name: InsertNotifyLog :one
INSERT INTO notify_logs (channel, order_no, provider_ref, payload, outcome)
VALUES (@channel, sqlc.narg(order_no), sqlc.narg(provider_ref), @payload, @outcome)
RETURNING id;

-- name: SetNotifyLogOutcome :exec
UPDATE notify_logs SET outcome = @outcome WHERE id = @id;

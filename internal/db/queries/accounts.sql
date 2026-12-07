-- ============ 运营账号 ============

-- name: GetAdminByUsername :one
SELECT * FROM admins WHERE username = @username;

-- name: GetAdmin :one
SELECT * FROM admins WHERE id = @id;

-- name: LockAdmin :one
SELECT * FROM admins WHERE id = @id FOR UPDATE;

-- name: LockAdminForLogin :one
-- 改密与签发会话争用同一行：验证过的旧密码不能在改密提交之后换到会话。
SELECT id, username, role FROM admins
WHERE id = @id AND password_hash = @password_hash FOR SHARE;

-- name: CountAdmins :one
SELECT count(*) FROM admins;

-- name: InsertAdmin :one
INSERT INTO admins (username, role, password_hash) VALUES (@username, @role, @password_hash)
ON CONFLICT (username) DO NOTHING
RETURNING id;

-- name: UpdateAdminCredentials :one
UPDATE admins SET username = @username, password_hash = @password_hash, version = version + 1, updated_at = now()
WHERE id = @id
RETURNING id;

-- name: ListAdmins :many
SELECT id, username, role, created_at, updated_at FROM admins ORDER BY role, id;

-- name: DeleteOperator :one
DELETE FROM admins WHERE id = @id AND role = 'operator' RETURNING username;

-- name: InsertAdminSession :exec
INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES (@token_hash, @admin_id, @expires_at);

-- name: GetAdminSession :one
SELECT a.id, a.username, a.role
FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
WHERE s.token_hash = @token_hash AND s.expires_at > clock_timestamp();

-- name: LockAdminSession :one
-- 写操作在事务内锁住会话行，与退出登录、改密、撤销账号互斥直到提交。
SELECT a.id, a.username, a.role
FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
WHERE s.token_hash = @token_hash AND s.expires_at > clock_timestamp()
FOR SHARE OF s;

-- name: DeleteAdminSession :exec
DELETE FROM admin_sessions WHERE token_hash = @token_hash;

-- name: DeleteAdminSessions :exec
DELETE FROM admin_sessions WHERE admin_id = @admin_id;

-- ============ 买家账号 ============

-- name: GetBuyerByEmail :one
SELECT * FROM buyers WHERE email = @email;

-- name: GetBuyer :one
SELECT * FROM buyers WHERE id = @id;

-- name: LockBuyerForLogin :one
SELECT id, email FROM buyers WHERE id = @id AND password_hash = @password_hash FOR UPDATE;

-- name: InsertBuyer :one
INSERT INTO buyers (email, password_hash) VALUES (@email, @password_hash)
ON CONFLICT (email) DO NOTHING
RETURNING id;

-- name: UpdateBuyerPassword :one
UPDATE buyers SET password_hash = @password_hash, updated_at = now() WHERE email = @email RETURNING id;

-- name: InsertBuyerSession :exec
INSERT INTO buyer_sessions (token_hash, buyer_id, expires_at) VALUES (@token_hash, @buyer_id, @expires_at);

-- name: GetBuyerSession :one
SELECT b.id, b.email
FROM buyer_sessions s JOIN buyers b ON b.id = s.buyer_id
WHERE s.token_hash = @token_hash AND s.expires_at > clock_timestamp();

-- name: LockBuyerSession :one
SELECT b.id, b.email
FROM buyer_sessions s JOIN buyers b ON b.id = s.buyer_id
WHERE s.token_hash = @token_hash AND s.expires_at > clock_timestamp()
FOR SHARE OF s;

-- name: DeleteBuyerSession :exec
DELETE FROM buyer_sessions WHERE token_hash = @token_hash;

-- name: DeleteBuyerSessions :exec
DELETE FROM buyer_sessions WHERE buyer_id = @buyer_id;

-- name: UpsertBuyerChallenge :one
-- 每个（邮箱, 用途）只保留最新的验证码。距上次发送不足冷却时间时不更新、不返回行。
INSERT INTO buyer_challenges (email, purpose, code_hash, expires_at)
VALUES (@email, @purpose, @code_hash, @expires_at)
ON CONFLICT (email, purpose) DO UPDATE
SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, created_at = now()
WHERE buyer_challenges.created_at <= now() - make_interval(secs => @cooldown_seconds::int)
RETURNING expires_at;

-- name: LockBuyerChallenge :one
SELECT code_hash, attempts, (expires_at > clock_timestamp())::boolean AS active
FROM buyer_challenges WHERE email = @email AND purpose = @purpose FOR UPDATE;

-- name: BumpBuyerChallengeAttempts :exec
UPDATE buyer_challenges SET attempts = attempts + 1 WHERE email = @email AND purpose = @purpose;

-- name: DeleteBuyerChallenge :exec
DELETE FROM buyer_challenges WHERE email = @email AND purpose = @purpose;

-- name: DeleteBuyerChallenges :exec
DELETE FROM buyer_challenges WHERE email = @email;

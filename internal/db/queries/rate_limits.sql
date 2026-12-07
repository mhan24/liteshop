-- name: HitRateLimit :one
-- 固定窗口计数：把当前时间对齐到窗口起点后原子自增，返回本窗口内的累计次数。
INSERT INTO rate_limits (namespace, bucket_key, window_start, hits)
VALUES (
    @namespace,
    @bucket_key,
    to_timestamp(floor(extract(epoch FROM clock_timestamp()) / @window_seconds::int) * @window_seconds::int),
    1
)
ON CONFLICT (namespace, bucket_key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
RETURNING hits, window_start;

-- name: ResetRateLimit :exec
DELETE FROM rate_limits WHERE namespace = @namespace AND bucket_key = @bucket_key;

-- name: PurgeRateLimits :execrows
DELETE FROM rate_limits
WHERE (namespace, bucket_key, window_start) IN (
    SELECT r.namespace, r.bucket_key, r.window_start FROM rate_limits r
    WHERE r.window_start < @before
    LIMIT @batch_size
);

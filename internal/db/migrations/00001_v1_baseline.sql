-- +goose Up
-- LiteShop v1 基线（PostgreSQL 18）。
--
-- 金额一律是 BIGINT「分」，禁止浮点参与运算。
-- 所有可编辑实体带整型 version 作乐观锁；状态不变量尽量写成 CHECK，
-- 让数据库而不是应用代码成为最后一道防线。

CREATE TYPE admin_role AS ENUM ('owner', 'operator');
CREATE TYPE catalog_status AS ENUM ('on', 'off');
CREATE TYPE fulfillment_type AS ENUM ('auto', 'manual');
CREATE TYPE card_status AS ENUM ('available', 'reserved', 'sold');
CREATE TYPE order_status AS ENUM (
    'awaiting_payment_init', 'awaiting_payment', 'cancelling', 'needs_review', 'paid', 'completed', 'closed'
);
CREATE TYPE payment_channel AS ENUM ('litepay', 'mock');
CREATE TYPE payment_status AS ENUM ('pending', 'confirmed', 'expired', 'failed', 'late');
CREATE TYPE buyer_challenge_purpose AS ENUM ('register', 'reset');
CREATE TYPE support_case_status AS ENUM ('open', 'closed');
CREATE TYPE support_event_action AS ENUM ('reply', 'supplement', 'close');

-- ============ 站点配置 ============

-- 按 site / litepay / smtp / turnstile / telegram 分组，各组独立行锁与乐观锁。
-- 组内的密钥字段以 enc:v2 密文保存。
CREATE TABLE settings (
    group_key  TEXT PRIMARY KEY,
    data       JSONB NOT NULL DEFAULT '{}'::jsonb,
    version    INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT settings_group_known CHECK (group_key IN ('site', 'litepay', 'smtp', 'turnstile', 'telegram'))
);

-- 网关凭据。支付记录引用建单时的凭据，轮换密钥后旧支付的回调仍能验签。
CREATE TABLE gateway_credentials (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel    payment_channel NOT NULL,
    origin     TEXT NOT NULL,
    token_enc  TEXT NOT NULL,
    active     BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gateway_credentials_active_uq ON gateway_credentials (channel) WHERE active;

-- ============ 运营账号 ============

CREATE TABLE admins (
    id            INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    role          admin_role NOT NULL DEFAULT 'operator',
    password_hash TEXT NOT NULL,
    version       INT NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    admin_id   INT NOT NULL REFERENCES admins (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX admin_sessions_admin_idx ON admin_sessions (admin_id);
CREATE INDEX admin_sessions_expires_idx ON admin_sessions (expires_at);

-- ============ 买家账号 ============

CREATE TABLE buyers (
    id            INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT buyers_email_normalized CHECK (email = lower(email))
);

CREATE TABLE buyer_sessions (
    token_hash TEXT PRIMARY KEY,
    buyer_id   INT NOT NULL REFERENCES buyers (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX buyer_sessions_buyer_idx ON buyer_sessions (buyer_id);
CREATE INDEX buyer_sessions_expires_idx ON buyer_sessions (expires_at);

-- 邮箱验证码。每个（邮箱, 用途）同一时刻只有一个有效验证码；
-- 只存验证码的 HMAC，attempts 限制暴力猜测。
CREATE TABLE buyer_challenges (
    email      TEXT NOT NULL,
    purpose    buyer_challenge_purpose NOT NULL,
    code_hash  TEXT NOT NULL,
    attempts   INT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (email, purpose),
    CONSTRAINT buyer_challenges_email_normalized CHECK (email = lower(email))
);
CREATE INDEX buyer_challenges_expires_idx ON buyer_challenges (expires_at);

-- ============ 商品目录 ============

CREATE TABLE categories (
    id          INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort_order  INT NOT NULL DEFAULT 0,
    version     INT NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE products (
    id          INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_id INT REFERENCES categories (id) ON DELETE SET NULL,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status      catalog_status NOT NULL DEFAULT 'on',
    image_url   TEXT,
    sort_order  INT NOT NULL DEFAULT 0,
    version     INT NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX products_category_idx ON products (category_id);
CREATE INDEX products_status_idx ON products (status);

CREATE TABLE skus (
    id               INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id       INT NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
    code             TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    price_cents      BIGINT NOT NULL,
    status           catalog_status NOT NULL DEFAULT 'on',
    fulfillment_type fulfillment_type NOT NULL,
    -- 人工交付规格的可售数量，下单事务内预扣、关单时归还。
    manual_stock     INT NOT NULL DEFAULT 0,
    -- 人工交付规格要求买家填写的字段名（如「充值账号」）。
    input_fields     JSONB NOT NULL DEFAULT '[]'::jsonb,
    sort_order       INT NOT NULL DEFAULT 0,
    version          INT NOT NULL DEFAULT 1,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT skus_price_range CHECK (price_cents BETWEEN 1 AND 99999999),
    CONSTRAINT skus_manual_stock_nonnegative CHECK (manual_stock >= 0),
    CONSTRAINT skus_input_fields_array CHECK (jsonb_typeof(input_fields) = 'array'),
    CONSTRAINT skus_auto_has_no_manual_data
        CHECK (fulfillment_type = 'manual' OR (manual_stock = 0 AND input_fields = '[]'::jsonb))
);
CREATE INDEX skus_product_idx ON skus (product_id);

-- ============ 订单 ============

CREATE TABLE orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_no            TEXT NOT NULL UNIQUE,
    email               TEXT NOT NULL,
    -- 会员下单或事后认领的归属；注销会员不删除订单。
    buyer_id            INT REFERENCES buyers (id) ON DELETE SET NULL,
    -- 游客查单密码（Argon2id）。明文只经由 checkout_receipts 短期回显。
    query_password_hash TEXT NOT NULL,
    status              order_status NOT NULL DEFAULT 'awaiting_payment_init',
    total_cents         BIGINT NOT NULL,
    expires_at          TIMESTAMPTZ,
    paid_at             TIMESTAMPTZ,
    completed_at        TIMESTAMPTZ,
    closed_at           TIMESTAMPTZ,
    close_reason        TEXT,
    review_reason       TEXT,
    version             INT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT orders_email_normalized CHECK (email = lower(email)),
    CONSTRAINT orders_total_positive CHECK (total_cents > 0),
    CONSTRAINT orders_awaiting_payment_has_deadline CHECK (status <> 'awaiting_payment' OR expires_at IS NOT NULL),
    CONSTRAINT orders_paid_has_timestamp CHECK (status NOT IN ('paid', 'completed') OR paid_at IS NOT NULL),
    CONSTRAINT orders_completed_has_timestamp CHECK (status <> 'completed' OR completed_at IS NOT NULL),
    CONSTRAINT orders_closed_has_timestamp CHECK (status <> 'closed' OR closed_at IS NOT NULL),
    CONSTRAINT orders_review_has_reason CHECK (status <> 'needs_review' OR review_reason IS NOT NULL)
);
CREATE INDEX orders_created_idx ON orders (created_at DESC, id DESC);
CREATE INDEX orders_email_idx ON orders (email);
CREATE INDEX orders_buyer_idx ON orders (buyer_id) WHERE buyer_id IS NOT NULL;
CREATE INDEX orders_status_idx ON orders (status, created_at DESC);
CREATE INDEX orders_expiring_idx ON orders (expires_at) WHERE status = 'awaiting_payment';

-- 结账幂等回执：同一 Idempotency-Key 重放时返回同一订单与查单密码。
-- 密码密文只保留 24 小时，过期后由清理任务删除。
CREATE TABLE checkout_receipts (
    checkout_key_hash  TEXT PRIMARY KEY,
    order_id           UUID NOT NULL UNIQUE REFERENCES orders (id) ON DELETE CASCADE,
    fingerprint        TEXT NOT NULL,
    query_password_enc TEXT NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX checkout_receipts_expires_idx ON checkout_receipts (expires_at);

-- 订单行保存下单时的商品快照，此后改名改价不影响历史订单。
-- 是否已交付以 deliveries 中是否存在对应行为唯一事实来源。
CREATE TABLE order_items (
    id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id         UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    product_id       INT REFERENCES products (id) ON DELETE SET NULL,
    product_name     TEXT NOT NULL,
    sku_id           INT REFERENCES skus (id) ON DELETE SET NULL,
    sku_name         TEXT NOT NULL,
    sku_code         TEXT NOT NULL,
    fulfillment_type fulfillment_type NOT NULL,
    input_values     JSONB NOT NULL DEFAULT '{}'::jsonb,
    unit_price_cents BIGINT NOT NULL,
    quantity         INT NOT NULL,
    line_total_cents BIGINT NOT NULL,
    CONSTRAINT order_items_order_pair UNIQUE (order_id, id),
    CONSTRAINT order_items_price_positive CHECK (unit_price_cents > 0),
    CONSTRAINT order_items_quantity_positive CHECK (quantity > 0),
    CONSTRAINT order_items_line_total CHECK (line_total_cents = unit_price_cents * quantity)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_product_idx ON order_items (product_id);
CREATE INDEX order_items_sku_idx ON order_items (sku_id);

-- ============ 卡密库存 ============

CREATE TABLE card_batches (
    id                  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku_id              INT NOT NULL REFERENCES skus (id) ON DELETE RESTRICT,
    label               TEXT NOT NULL,
    imported_count      INT NOT NULL DEFAULT 0,
    created_by_admin_id INT REFERENCES admins (id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT card_batches_sku_id_pair UNIQUE (sku_id, id)
);

-- available → reserved（下单锁卡）→ sold（支付确认）；reserved 可释放回 available。
-- 内容只存密文；content_hash 是带密钥的 HMAC，用于同规格去重。
CREATE TABLE cards (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku_id        INT NOT NULL,
    batch_id      INT NOT NULL,
    content_hash  TEXT NOT NULL,
    content_enc   TEXT NOT NULL,
    status        card_status NOT NULL DEFAULT 'available',
    order_item_id BIGINT REFERENCES order_items (id) ON DELETE RESTRICT,
    sold_at       TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT cards_batch_fk FOREIGN KEY (sku_id, batch_id) REFERENCES card_batches (sku_id, id) ON DELETE RESTRICT,
    CONSTRAINT cards_sku_content_uq UNIQUE (sku_id, content_hash),
    CONSTRAINT cards_state CHECK (
        (status = 'available' AND order_item_id IS NULL AND sold_at IS NULL)
        OR (status = 'reserved' AND order_item_id IS NOT NULL AND sold_at IS NULL)
        OR (status = 'sold' AND order_item_id IS NOT NULL AND sold_at IS NOT NULL)
    )
);
CREATE INDEX cards_available_idx ON cards (sku_id, id) WHERE status = 'available';
CREATE INDEX cards_order_item_idx ON cards (order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX cards_batch_idx ON cards (batch_id);
CREATE INDEX cards_sku_status_idx ON cards (sku_id, status, id);

-- ============ 支付 ============

CREATE TABLE payments (
    id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id              UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    channel               payment_channel NOT NULL,
    gateway_credential_id BIGINT REFERENCES gateway_credentials (id) ON DELETE RESTRICT,
    -- 网关交易号；建单响应丢失时为 NULL。
    provider_ref          TEXT,
    status                payment_status NOT NULL DEFAULT 'pending',
    -- 每单只有一条当前支付尝试，重新发起支付会作废旧尝试。
    is_current            BOOLEAN NOT NULL DEFAULT true,
    amount_cents          BIGINT NOT NULL,
    payment_url           TEXT,
    raw                   JSONB,
    expires_at            TIMESTAMPTZ,
    confirmed_at          TIMESTAMPTZ,
    -- 迟到款（late）的人工核销记录。
    reviewed_by_admin_id  INT REFERENCES admins (id) ON DELETE SET NULL,
    review_note           TEXT,
    reviewed_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT payments_amount_positive CHECK (amount_cents > 0),
    CONSTRAINT payments_review_complete CHECK ((reviewed_at IS NULL) = (review_note IS NULL))
);
-- 幂等锚点：同一网关的同一笔交易只能入账一次。
CREATE UNIQUE INDEX payments_channel_ref_uq ON payments (channel, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX payments_current_uq ON payments (order_id) WHERE is_current;
CREATE INDEX payments_order_idx ON payments (order_id);
CREATE INDEX payments_late_unreviewed_idx ON payments (created_at) WHERE status = 'late' AND reviewed_at IS NULL;

-- ============ 交付 ============

-- 每个订单行至多一条交付记录（幂等锚点）。只保存交付内容密文，
-- 邮件投递状态由 River 任务负责。
CREATE TABLE deliveries (
    id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_item_id         BIGINT NOT NULL UNIQUE,
    order_id              UUID NOT NULL,
    content_enc           TEXT NOT NULL,
    delivered_by_admin_id INT REFERENCES admins (id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT deliveries_item_fk FOREIGN KEY (order_id, order_item_id)
        REFERENCES order_items (order_id, id) ON DELETE CASCADE
);
CREATE INDEX deliveries_order_idx ON deliveries (order_id);

-- ============ 售后 ============

CREATE TABLE support_cases (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_item_id BIGINT NOT NULL REFERENCES order_items (id) ON DELETE CASCADE,
    reason        TEXT NOT NULL,
    status        support_case_status NOT NULL DEFAULT 'open',
    resolution    TEXT,
    version       INT NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at     TIMESTAMPTZ,
    CONSTRAINT support_cases_closed_has_timestamp CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
-- 同一订单行同时只能有一张未结工单。
CREATE UNIQUE INDEX support_cases_open_item_uq ON support_cases (order_item_id) WHERE status = 'open';
CREATE INDEX support_cases_item_idx ON support_cases (order_item_id);
CREATE INDEX support_cases_open_idx ON support_cases (created_at) WHERE status = 'open';

CREATE TABLE support_events (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    case_id        BIGINT NOT NULL REFERENCES support_cases (id) ON DELETE CASCADE,
    action         support_event_action NOT NULL,
    actor_admin_id INT REFERENCES admins (id) ON DELETE SET NULL,
    actor_name     TEXT NOT NULL,
    message        TEXT NOT NULL,
    -- 补发内容（卡密等）密文，仅 supplement 事件有值。
    content_enc    TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT support_events_content_only_on_supplement CHECK (content_enc IS NULL OR action = 'supplement')
);
CREATE INDEX support_events_case_idx ON support_events (case_id, id);

-- 退款是独立账务事实：可挂在售后工单上，也可直接针对订单或迟到款登记。
CREATE TABLE refunds (
    id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id             UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
    -- 为空表示整单退款（如迟到款原路退回）。
    order_item_id        BIGINT REFERENCES order_items (id) ON DELETE RESTRICT,
    payment_id           BIGINT REFERENCES payments (id) ON DELETE RESTRICT,
    support_case_id      BIGINT REFERENCES support_cases (id) ON DELETE SET NULL,
    amount_cents         BIGINT NOT NULL,
    -- 外部退款凭证号（链上哈希、转账流水），全局唯一防止重复登记。
    external_ref         TEXT NOT NULL UNIQUE,
    reason               TEXT NOT NULL,
    recorded_by_admin_id INT REFERENCES admins (id) ON DELETE SET NULL,
    recorded_by_name     TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT refunds_amount_positive CHECK (amount_cents > 0)
);
CREATE INDEX refunds_order_idx ON refunds (order_id);
CREATE INDEX refunds_item_idx ON refunds (order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX refunds_payment_idx ON refunds (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX refunds_case_idx ON refunds (support_case_id) WHERE support_case_id IS NOT NULL;

-- ============ 审计 ============

-- 支付网关回调原文，用于事后对账与排障。
CREATE TABLE notify_logs (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel      payment_channel NOT NULL,
    order_no     TEXT,
    provider_ref TEXT,
    payload      TEXT NOT NULL,
    outcome      TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notify_logs_created_idx ON notify_logs (created_at);
CREATE INDEX notify_logs_order_idx ON notify_logs (order_no) WHERE order_no IS NOT NULL;

CREATE TABLE audit_logs (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_admin_id INT REFERENCES admins (id) ON DELETE SET NULL,
    actor_name     TEXT NOT NULL,
    action         TEXT NOT NULL,
    detail         TEXT,
    ip             TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at);
CREATE INDEX audit_logs_action_idx ON audit_logs (action, created_at);

-- ============ 限流 ============

-- 固定窗口计数。UNLOGGED：崩溃后丢失计数无妨，换来不写 WAL 的开销。
-- namespace 把公开流量、登录、Webhook 与后台隔离开，公共扫描不会饿死支付回调。
CREATE UNLOGGED TABLE rate_limits (
    namespace    TEXT NOT NULL,
    bucket_key   TEXT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    hits         INT NOT NULL DEFAULT 1,
    PRIMARY KEY (namespace, bucket_key, window_start)
);
CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);

-- +goose Down
DROP TABLE IF EXISTS rate_limits, audit_logs, notify_logs, refunds, support_events, support_cases, deliveries,
    payments, cards, card_batches, order_items, checkout_receipts, orders, skus, products, categories,
    buyer_challenges, buyer_sessions, buyers, admin_sessions, admins, gateway_credentials, settings;
DROP TYPE IF EXISTS support_event_action, support_case_status, buyer_challenge_purpose, payment_status,
    payment_channel, order_status, card_status, fulfillment_type, catalog_status, admin_role;

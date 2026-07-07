-- Migration number: 0001    2026-07-08
-- 初始 schema：用户、积分流水、订单、兑换码、整理任务
-- 设计原则：余额 = SUM(credit_ledger.delta)，不单独存余额字段

CREATE TABLE users (
  id          TEXT PRIMARY KEY,              -- uuid
  email       TEXT UNIQUE,
  google_sub  TEXT UNIQUE,                   -- Google OAuth subject
  region      TEXT NOT NULL DEFAULT 'intl',  -- 'cn' | 'intl'
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE credit_ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id),
  delta       INTEGER NOT NULL,              -- 正数入账，负数消耗
  reason      TEXT NOT NULL,                 -- signup_bonus | classify | organize | recharge | redeem | refund
  order_id    TEXT,                          -- 入账时关联 orders.id
  created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_ledger_user ON credit_ledger(user_id, created_at);

CREATE TABLE orders (
  id                 TEXT PRIMARY KEY,       -- uuid
  user_id            TEXT NOT NULL REFERENCES users(id),
  provider           TEXT NOT NULL,          -- paddle | lemonsqueezy | redeem | wechat | alipay
  provider_order_id  TEXT,
  amount_cents       INTEGER NOT NULL,       -- 以最小货币单位计
  currency           TEXT NOT NULL,          -- CNY | USD
  credits            INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending', -- pending | paid | failed | refunded
  created_at         INTEGER NOT NULL DEFAULT (unixepoch()),
  paid_at            INTEGER
);
CREATE INDEX idx_orders_user ON orders(user_id);
-- webhook 幂等：同一供应商订单号只入账一次
CREATE UNIQUE INDEX idx_orders_provider ON orders(provider, provider_order_id);

CREATE TABLE redeem_codes (
  code         TEXT PRIMARY KEY,
  credits      INTEGER NOT NULL,
  batch        TEXT,                         -- 批次号，便于对账/作废整批
  redeemed_by  TEXT REFERENCES users(id),
  redeemed_at  INTEGER,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE organize_jobs (
  id           TEXT PRIMARY KEY,             -- uuid
  user_id      TEXT NOT NULL REFERENCES users(id),
  status       TEXT NOT NULL DEFAULT 'preview', -- preview | applied | reverted
  plan_json    TEXT NOT NULL,                -- 整理方案快照，预览/应用/撤销的依据
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  applied_at   INTEGER,
  reverted_at  INTEGER
);
CREATE INDEX idx_jobs_user ON organize_jobs(user_id, created_at);

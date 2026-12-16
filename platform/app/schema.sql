-- HeteroFleet AI 算力管理平台 控制面库表（本地 Docker 联调版，PostgreSQL 17 承载，数据访问层隔离、openGauss 兼容语法）

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  display_name VARCHAR(64) NOT NULL,
  dept_id INT NOT NULL,
  dept_name VARCHAR(64) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'user',          -- admin / user
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',      -- 内部 / 秘密
  virtual_key VARCHAR(64),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS config (
  key VARCHAR(64) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by VARCHAR(64),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quota (
  gpu_type VARCHAR(32) PRIMARY KEY,
  total INT NOT NULL DEFAULT 0,
  used INT NOT NULL DEFAULT 0,
  locked INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gpu_node (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(64) UNIQUE NOT NULL,
  gpu_type VARCHAR(32) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',      -- pending / active / maintenance / offline / retired
  labels TEXT,
  joined_at TIMESTAMP NOT NULL DEFAULT NOW(),
  last_heartbeat TIMESTAMP,
  removed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS gpu_device (
  id BIGSERIAL PRIMARY KEY,
  node_id BIGINT NOT NULL REFERENCES gpu_node(id),
  device_index INT NOT NULL,
  gpu_type VARCHAR(32) NOT NULL,
  uuid VARCHAR(128) UNIQUE NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',     -- pending / healthy / suspect / isolated / maintenance / offline / retired
  fault_code VARCHAR(128),
  fault_since TIMESTAMP,
  last_seen TIMESTAMP,
  UNIQUE (node_id, device_index)
);

CREATE TABLE IF NOT EXISTS resource_event (
  id BIGSERIAL PRIMARY KEY,
  event_id VARCHAR(96) UNIQUE NOT NULL,
  type VARCHAR(24) NOT NULL,                          -- discover / admit / fault / isolate / restore / remove / drift
  node_id BIGINT,
  device_id BIGINT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor VARCHAR(64) NOT NULL DEFAULT 'system',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(64) UNIQUE NOT NULL,
  owner_id BIGINT NOT NULL REFERENCES users(id),
  type VARCHAR(32) NOT NULL,                          -- knowledge_base / agent / inference / training / external_system
  dept_id INT NOT NULL,
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',
  state VARCHAR(16) NOT NULL DEFAULT 'active',       -- active / archived / disabled
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_quota (
  id BIGSERIAL PRIMARY KEY,
  app_id BIGINT NOT NULL REFERENCES app(id),
  gpu_type VARCHAR(32) NOT NULL,
  limit_total INT NOT NULL DEFAULT 0,
  reserved INT NOT NULL DEFAULT 0,
  used INT NOT NULL DEFAULT 0,
  valid_from DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_until DATE NOT NULL DEFAULT (CURRENT_DATE + 180),
  state VARCHAR(16) NOT NULL DEFAULT 'active',       -- active / notifying / frozen / draining / expired
  UNIQUE (app_id, gpu_type),
  CHECK (used >= 0),
  CHECK (limit_total >= 0)
);

CREATE TABLE IF NOT EXISTS quota_request (
  id BIGSERIAL PRIMARY KEY,
  app_id BIGINT NOT NULL REFERENCES app(id),
  gpu_type VARCHAR(32) NOT NULL,
  limit_total INT NOT NULL,
  reserved INT NOT NULL DEFAULT 0,
  peak_basis INT NOT NULL DEFAULT 0,
  valid_months INT NOT NULL DEFAULT 6,
  purpose VARCHAR(256),
  state VARCHAR(16) NOT NULL DEFAULT 'pending',      -- pending / approved / rejected / revoked / expired
  reviewer VARCHAR(64),
  review_comment VARCHAR(256),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS app_access_request (
  id BIGSERIAL PRIMARY KEY,
  app_name VARCHAR(64) NOT NULL,
  app_type VARCHAR(32) NOT NULL DEFAULT 'external_system',
  owner_id BIGINT NOT NULL REFERENCES users(id),
  dept_id INT NOT NULL,
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',
  scopes VARCHAR(256) NOT NULL DEFAULT '',
  ip_whitelist VARCHAR(256) NOT NULL DEFAULT '',
  purpose VARCHAR(256),
  state VARCHAR(16) NOT NULL DEFAULT 'pending',      -- pending / approved / rejected
  reviewer VARCHAR(64),
  review_comment VARCHAR(256),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS app_credential (
  id BIGSERIAL PRIMARY KEY,
  app_id BIGINT NOT NULL UNIQUE REFERENCES app(id),
  app_key VARCHAR(64) UNIQUE NOT NULL,
  secret_hash VARCHAR(128) NOT NULL,
  scopes VARCHAR(256) NOT NULL DEFAULT '',
  ip_whitelist VARCHAR(256) NOT NULL DEFAULT '',
  state VARCHAR(16) NOT NULL DEFAULT 'active',       -- active / disabled / revoked
  virtual_key_id VARCHAR(64),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS task (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  app_id BIGINT NOT NULL REFERENCES app(id),
  dept_id INT NOT NULL,
  task_type VARCHAR(32) NOT NULL,                     -- inference / kb_qa / agent / training
  required_gpu INT NOT NULL DEFAULT 1,
  gpu_type VARCHAR(32),
  duration_min INT NOT NULL DEFAULT 1,
  duration_sec INT NOT NULL DEFAULT 0,   -- 本地联调以秒计；为 0 时按 duration_min 计算
  state VARCHAR(32) NOT NULL DEFAULT 'SUBMITTED',
  priority INT NOT NULL DEFAULT 0,
  prompt TEXT,
  logical_model VARCHAR(64),
  error VARCHAR(256),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  started_at TIMESTAMP,
  finished_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS allocation (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES task(id),
  pod_name VARCHAR(64),
  namespace VARCHAR(64) NOT NULL DEFAULT 'ai-tasks',
  resource_request JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',       -- pending / bound / released
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_queue (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL UNIQUE REFERENCES task(id),
  app_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  dept_id INT NOT NULL,
  task_type VARCHAR(32) NOT NULL,
  required_gpu INT NOT NULL,
  gpu_type VARCHAR(32) NOT NULL,
  enqueue_at TIMESTAMP NOT NULL DEFAULT NOW(),
  status VARCHAR(16) NOT NULL DEFAULT 'WAITING',      -- WAITING / FULFILLED / CANCELLED
  queue_scope VARCHAR(16) NOT NULL DEFAULT 'global'   -- app / global
);

CREATE TABLE IF NOT EXISTS usage (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT,
  app_id BIGINT NOT NULL,
  user_id BIGINT,
  dept_id INT,
  logical_model VARCHAR(64),
  routed_model VARCHAR(64),
  task_type VARCHAR(32),
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  total_tokens INT NOT NULL DEFAULT 0,
  gpu_seconds INT NOT NULL DEFAULT 0,
  started_at TIMESTAMP,
  finished_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit (
  id BIGSERIAL PRIMARY KEY,
  actor VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  target VARCHAR(160),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  ts TIMESTAMP NOT NULL DEFAULT NOW(),
  result VARCHAR(16) NOT NULL DEFAULT 'success'
);

CREATE TABLE IF NOT EXISTS route_rule (
  logical_model VARCHAR(64) PRIMARY KEY,
  task_type VARCHAR(32) NOT NULL DEFAULT 'all',
  max_clearance INT NOT NULL DEFAULT 2,
  candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  fallback JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS backend (
  backend_id VARCHAR(64) PRIMARY KEY,
  model_name VARCHAR(64) NOT NULL,
  chip_type VARCHAR(32) NOT NULL,
  runtime VARCHAR(32) NOT NULL,
  endpoint VARCHAR(128) NOT NULL,
  max_clearance INT NOT NULL DEFAULT 1,
  health VARCHAR(16) NOT NULL DEFAULT 'healthy'
);

CREATE TABLE IF NOT EXISTS model (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(64) NOT NULL,
  version VARCHAR(32) NOT NULL DEFAULT 'v1',
  format VARCHAR(24) NOT NULL DEFAULT 'safetensors',
  params VARCHAR(24) NOT NULL DEFAULT '7B',
  source VARCHAR(32) NOT NULL DEFAULT 'preset',
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',
  logical_model VARCHAR(64) NOT NULL,
  runtime VARCHAR(32) NOT NULL DEFAULT 'vLLM',
  status VARCHAR(16) NOT NULL DEFAULT 'registered',   -- registered / deploying / running / stopped / error
  backend_id VARCHAR(64),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS knowledge_base (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(64) NOT NULL,
  owner_id BIGINT NOT NULL REFERENCES users(id),
  dept_id INT NOT NULL,
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',
  status VARCHAR(16) NOT NULL DEFAULT 'ready',        -- ready / reindexing
  docs_count INT NOT NULL DEFAULT 0,
  chunks_count INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kb_document (
  id BIGSERIAL PRIMARY KEY,
  kb_id BIGINT NOT NULL REFERENCES knowledge_base(id),
  name VARCHAR(128) NOT NULL,
  sec_level VARCHAR(16) NOT NULL DEFAULT '内部',
  status VARCHAR(16) NOT NULL DEFAULT 'indexed',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(64) NOT NULL,
  owner_id BIGINT NOT NULL REFERENCES users(id),
  dept_id INT NOT NULL,
  prompt TEXT NOT NULL,
  tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  logical_model VARCHAR(64) NOT NULL DEFAULT 'general-chat'
);

CREATE INDEX IF NOT EXISTS idx_task_state ON task(state);
CREATE INDEX IF NOT EXISTS idx_task_app ON task(app_id);
CREATE INDEX IF NOT EXISTS idx_queue_status ON task_queue(status, enqueue_at);
CREATE INDEX IF NOT EXISTS idx_usage_app ON usage(app_id, finished_at);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts DESC);

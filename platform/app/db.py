"""数据库连接、初始化与演示种子数据。"""
import json
import os
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, date

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from security import CLEARANCE, new_app_key, new_app_secret, hash_secret

DSN = os.environ.get("DATABASE_URL", "postgresql://heterofleet:heterofleet@db:5432/heterofleet")
BASE_DIR = os.path.dirname(os.path.abspath(__file__))


@contextmanager
def tx():
    conn = psycopg.connect(DSN, row_factory=dict_row)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@contextmanager
def conn_ctx():
    conn = psycopg.connect(DSN, row_factory=dict_row)
    try:
        yield conn
    finally:
        conn.close()


def init_db():
    with conn_ctx() as conn:
        conn.autocommit = True
        sql = open(os.path.join(BASE_DIR, "schema.sql"), encoding="utf-8").read()
        for stmt in [s.strip() for s in sql.split(";") if s.strip()]:
            conn.execute(stmt)
        conn.autocommit = False
    with tx() as conn:
        if conn.execute("SELECT count(*) AS c FROM users").fetchone()["c"] == 0:
            _seed(conn)


def get_config(conn, key, default=None):
    row = conn.execute("SELECT value FROM config WHERE key=%s", (key,)).fetchone()
    return row["value"] if row else default


def audit(conn, actor, action, target=None, detail=None, result="success"):
    conn.execute(
        "INSERT INTO audit(actor, action, target, detail, result) VALUES (%s,%s,%s,%s,%s)",
        (actor or "system", action, str(target) if target is not None else None,
         Jsonb(detail or {}), result),
    )


def add_event(conn, etype, node_id=None, device_id=None, detail=None, actor="system", event_id=None):
    conn.execute(
        """INSERT INTO resource_event(event_id, type, node_id, device_id, detail, actor)
           VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (event_id) DO NOTHING""",
        (event_id or uuid.uuid4().hex, etype, node_id, device_id,
         Jsonb(detail or {}), actor),
    )


def recompute_quota(conn, gpu_type=None):
    """quota.total 由 healthy 设备数派生，不人工维护。"""
    rows = conn.execute(
        """SELECT gpu_type, count(*) AS c FROM gpu_device
           WHERE state='healthy' GROUP BY gpu_type"""
    ).fetchall()
    counts = {r["gpu_type"]: r["c"] for r in rows}
    types = [gpu_type] if gpu_type else [r["gpu_type"] for r in conn.execute("SELECT gpu_type FROM quota").fetchall()]
    for gt in types:
        conn.execute(
            """UPDATE quota SET total=%s, updated_at=NOW() WHERE gpu_type=%s""",
            (counts.get(gt, 0), gt),
        )


# ---------------------------------------------------------------------------
# 演示种子数据：3 个节点、17 张卡的示例台账（NVIDIA / 海光 / 昇腾），可按实际集群替换
# ---------------------------------------------------------------------------
DEVICES = {
    "nvidia-worker": ("A100", [f"GPU-MOCK-{i}" for i in range(8)]),
    "hygon-worker": ("K100_AI", [f"HCU-{i:04d}" for i in range(1, 9)]),
    "ascend-worker": ("Ascend910B", ["MOCK-0"]),
}


def create_app_with_credential(conn, name, owner_id, app_type, dept_id, sec_level, scopes, ip_whitelist):
    app = conn.execute(
        """INSERT INTO app(name, owner_id, type, dept_id, sec_level)
           VALUES (%s,%s,%s,%s,%s) RETURNING *""",
        (name, owner_id, app_type, dept_id, sec_level),
    ).fetchone()
    key, secret = new_app_key(), new_app_secret()
    conn.execute(
        """INSERT INTO app_credential(app_id, app_key, secret_hash, scopes, ip_whitelist, virtual_key_id)
           VALUES (%s,%s,%s,%s,%s,%s)""",
        (app["id"], key, hash_secret(secret), scopes or "", ip_whitelist or "", f"vk-{app['id']}-{uuid.uuid4().hex[:8]}"),
    )
    return app, key, secret


def _seed(conn):
    users = [
        ("admin", "平台管理员", 1, "平台运维部", "admin", "秘密"),
        ("zhangwei", "张伟", 2, "设计部", "user", "内部"),
        ("lina", "李娜", 3, "工艺部", "user", "内部"),
        ("wangqiang", "王强", 4, "数据中心", "user", "秘密"),
    ]
    uid = {}
    for u in users:
        row = conn.execute(
            """INSERT INTO users(username, display_name, dept_id, dept_name, role, sec_level, virtual_key)
               VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
            (*u, "vk-user-" + u[0]),
        ).fetchone()
        uid[u[0]] = row["id"]

    for k, v in [("oversell_ratio", "1.3"), ("reserved_percent", "12"),
                 ("l1_upgrade_count", "3"), ("l1_upgrade_minutes", "10")]:
        conn.execute("INSERT INTO config(key, value) VALUES (%s,%s)", (k, v))

    # 硬件台账：3 个节点 17 张卡（与 HAMi-WebUI inventory 一致），初始全部已纳管
    first = True
    for node_name, (gpu_type, uuids) in DEVICES.items():
        node = conn.execute(
            """INSERT INTO gpu_node(name, gpu_type, state, labels, last_heartbeat)
               VALUES (%s,%s,'active',%s,NOW()) RETURNING id""",
            (node_name, gpu_type, json.dumps({"node-role": "worker"})),
        ).fetchone()
        conn.execute(
            """INSERT INTO quota(gpu_type, total, used, locked) VALUES (%s,0,0,0)
               ON CONFLICT (gpu_type) DO NOTHING""",
            (gpu_type,),
        )
        for idx, dev_uuid in enumerate(uuids):
            conn.execute(
                """INSERT INTO gpu_device(node_id, device_index, gpu_type, uuid, state, last_seen)
                   VALUES (%s,%s,%s,%s,'healthy',NOW())""",
                (node["id"], idx, gpu_type, dev_uuid),
            )
        event_id = f"seed-admit-{node_name}"
        add_event(conn, "admit", node_id=node["id"],
                  detail={"node": node_name, "gpu_type": gpu_type, "devices": len(uuids), "seed": True},
                  actor="admin", event_id=event_id)
        first = False
    recompute_quota(conn)

    # 业务应用与配额
    app_specs = [
        # name, owner, type, dept_id, sec_level, scopes, quotas[(gpu_type, limit, reserved)]
        ("质量知识库", "lina", "knowledge_base", 3, "内部", "general-chat,embedding-general",
         [("A100", 4, 2)]),
        ("工单智能助手", "zhangwei", "agent", 2, "内部", "general-chat,embedding-general",
         [("A100", 2, 0)]),
        ("数据分析助手", "wangqiang", "external_system", 4, "秘密", "secret-chat",
         [("K100_AI", 4, 0)]),
        ("装配质检推理服务", "lina", "inference", 3, "内部", "general-chat",
         [("K100_AI", 3, 0), ("A100", 2, 0)]),
        ("工艺仿真微调", "wangqiang", "training", 4, "秘密", "secret-chat",
         [("Ascend910B", 1, 0)]),
    ]
    app_ids = {}
    for name, owner, atype, dept, sec, scopes, quotas in app_specs:
        app, _, _ = create_app_with_credential(conn, name, uid[owner], atype, dept, sec, scopes, "")
        app_ids[name] = app["id"]
        for gt, limit, reserved in quotas:
            conn.execute(
                """INSERT INTO app_quota(app_id, gpu_type, limit_total, reserved, used, valid_until)
                   VALUES (%s,%s,%s,%s,0,CURRENT_DATE + 180)""",
                (app["id"], gt, limit, reserved),
            )

    # 路由与物理后端
    backends = [
        ("qwen-vllm-nvidia", "Qwen2.5-7B-Instruct", "NVIDIA", "vLLM", "http://qwen-chat.kb-harness.svc:8000/v1", 1, "healthy"),
        ("general-mindie-ascend", "Qwen2.5-7B-Instruct", "昇腾", "MindIE", "http://mindie-ascend.ai-tasks.svc:8000/v1", 2, "healthy"),
        ("secret-mindie-ascend", "Qwen2.5-14B-Instruct", "昇腾", "MindIE", "http://mindie-secret.ai-tasks.svc:8000/v1", 2, "healthy"),
        ("qwen-vllm-hygon", "Qwen2.5-7B-Instruct", "海光", "vLLM", "http://vllm-hygon.ai-tasks.svc:8000/v1", 2, "healthy"),
        ("bge-m3-nvidia", "bge-m3", "NVIDIA", "vLLM", "http://embed.kb-harness.svc:8000/v1", 1, "healthy"),
    ]
    for b in backends:
        conn.execute(
            """INSERT INTO backend(backend_id, model_name, chip_type, runtime, endpoint, max_clearance, health)
               VALUES (%s,%s,%s,%s,%s,%s,%s)""", b)

    routes = [
        ("general-chat", "all", 2,
         [{"backend_id": "qwen-vllm-nvidia", "priority": 1, "weight": 100},
          {"backend_id": "general-mindie-ascend", "priority": 2, "weight": 100}],
         ["general-mindie-ascend"]),
        ("secret-chat", "all", 2,
         [{"backend_id": "secret-mindie-ascend", "priority": 1, "weight": 100},
          {"backend_id": "qwen-vllm-hygon", "priority": 2, "weight": 100}],
         ["qwen-vllm-hygon"]),
        ("embedding-general", "all", 1,
         [{"backend_id": "bge-m3-nvidia", "priority": 1, "weight": 100}], []),
    ]
    for logical, tt, mc, cands, fb in routes:
        conn.execute(
            """INSERT INTO route_rule(logical_model, task_type, max_clearance, candidates, fallback, enabled)
               VALUES (%s,%s,%s,%s,%s,TRUE)""",
            (logical, tt, mc, Jsonb(cands), Jsonb(fb)),
        )

    models = [
        ("Qwen2.5-7B-Instruct", "v1.2", "safetensors", "7B", "preset", "内部", "general-chat", "vLLM", "running", "qwen-vllm-nvidia"),
        ("Qwen2.5-14B-Instruct", "v1.0", "safetensors", "14B", "preset", "秘密", "secret-chat", "MindIE", "running", "secret-mindie-ascend"),
        ("bge-m3", "v1.0", "safetensors", "0.6B", "repository", "内部", "embedding-general", "vLLM", "running", "bge-m3-nvidia"),
    ]
    for m in models:
        conn.execute(
            """INSERT INTO model(name, version, format, params, source, sec_level, logical_model, runtime, status, backend_id)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""", m)

    # 知识库与 Agent（数据面配置）
    for name, owner, dept, sec, docs in [
        ("装配工艺知识库", "lina", 3, "内部", 26),
        ("数据分析规程知识库", "wangqiang", 4, "秘密", 14),
    ]:
        kb = conn.execute(
            """INSERT INTO knowledge_base(name, owner_id, dept_id, sec_level, docs_count, chunks_count)
               VALUES (%s,%s,%s,%s,%s,%s) RETURNING id""",
            (name, uid[owner], dept, sec, docs, docs * 18),
        ).fetchone()
        for i in range(3):
            conn.execute(
                """INSERT INTO kb_document(kb_id, name, sec_level) VALUES (%s,%s,%s)""",
                (kb["id"], f"{name[:4]}-规范-{i + 1}.pdf", sec),
            )
    conn.execute(
        """INSERT INTO agent(name, owner_id, dept_id, prompt, tools, logical_model)
           VALUES (%s,%s,%s,%s,%s,%s)""",
        ("工单智能助手", uid["zhangwei"], 2,
         "你是设计部工单助理，回答需引用知识库来源，不臆造数据。",
         Jsonb([{"name": "search_knowledge", "desc": "检索知识库"}, {"name": "lookup_asset", "desc": "查询设备台账"}]),
         "general-chat"),
    )
    conn.execute(
        """INSERT INTO agent(name, owner_id, dept_id, prompt, tools, logical_model)
           VALUES (%s,%s,%s,%s,%s,%s)""",
        ("质量问答助手", uid["lina"], 3,
         "你是工艺质量问答助手，严格依据装配工艺知识库作答。",
         Jsonb([{"name": "search_knowledge", "desc": "检索知识库"}]),
         "general-chat"),
    )

    # 待审批：算力申请（工单智能助手 A100：2 → 3）与 API 接入申请（MES 报表助手）
    conn.execute(
        """INSERT INTO quota_request(app_id, gpu_type, limit_total, reserved, peak_basis, valid_months, purpose)
           VALUES (%s,'A100',3,0,2,6,'工单高峰在途任务排队，申请上调 A100 软上限至 3 卡')""",
        (app_ids["工单智能助手"],),
    )
    conn.execute(
        """INSERT INTO app_access_request(app_name, app_type, owner_id, dept_id, sec_level, scopes, ip_whitelist, purpose)
           VALUES ('MES 报表助手','external_system',%s,2,'内部','general-chat','10.20.0.0/16','MES 班组日报自动生成')""",
        (uid["zhangwei"],),
    )

    # 历史任务与用量（用于看板与统计初始展示）
    history = [
        ("zhangwei", "工单智能助手", 2, "agent", "general-chat", 3, 3, 1200, 380, 900),
        ("lina", "质量知识库", 3, "kb_qa", "general-chat", 5, 6, 1600, 420, 1200),
        ("wangqiang", "数据分析助手", 4, "inference", "secret-chat", 3, 4, 800, 260, 600),
        ("lina", "装配质检推理服务", 3, "inference", "general-chat", 6, 7, 2100, 640, 2400),
        ("wangqiang", "工艺仿真微调", 4, "training", "secret-chat", 2, 4, 0, 0, 14400),
        ("zhangwei", "工单智能助手", 2, "agent", "general-chat", 1, 2, 900, 310, 720),
    ]
    for username, app_name, dept, ttype, model, days_ago, dur_min, pt, ct, gpu_s in history:
        ts = datetime.now() - timedelta(days=days_ago)
        t = conn.execute(
            """INSERT INTO task(user_id, app_id, dept_id, task_type, required_gpu, gpu_type,
                                duration_min, state, prompt, logical_model, created_at, started_at, finished_at)
               VALUES (%s,%s,%s,%s,1,'A100',%s,'RELEASED',%s,%s,%s,%s,%s) RETURNING id""",
            (uid[username], app_ids[app_name], dept, ttype, dur_min,
             "历史演示任务", model, ts, ts, ts + timedelta(minutes=dur_min)),
        ).fetchone()
        conn.execute(
            """INSERT INTO usage(task_id, app_id, user_id, dept_id, logical_model, routed_model, task_type,
                                 prompt_tokens, completion_tokens, total_tokens, gpu_seconds, started_at, finished_at)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (t["id"], app_ids[app_name], uid[username], dept, model, "Qwen2.5-7B-Instruct", ttype,
             pt, ct, pt + ct, gpu_s, ts, ts + timedelta(minutes=dur_min)),
        )
    conn.execute(
        "INSERT INTO audit(actor, action, target, detail) VALUES ('system','SEED','local-poc', '{\"desc\":\"本地联调初始数据\"}'::jsonb)"
    )

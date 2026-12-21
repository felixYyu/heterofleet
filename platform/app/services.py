"""控制面领域逻辑：配额事务、排队、任务生命周期、硬件对账、模型部署。"""
import json
import os
import random
import string
import uuid
from datetime import datetime, timedelta, date

import httpx
from psycopg.types.json import Jsonb

from db import tx, audit, add_event, recompute_quota
from security import clearance_of

TASK_TYPES = ("inference", "kb_qa", "agent", "training")
TASK_TYPE_LABEL = {"inference": "模型推理", "kb_qa": "知识库问答", "agent": "Agent 执行", "training": "模型微调"}
DOMESTIC_GPU = ("K100_AI", "Ascend910B", "MLU370")
LOGICAL_TO_TASK = {"inference": "all", "kb_qa": "all", "agent": "all"}

SIM_SECONDS = {
    "inference": int(os.environ.get("SIM_INFER_SECONDS", "15")),
    "kb_qa": int(os.environ.get("SIM_KB_SECONDS", "18")),
    "agent": int(os.environ.get("SIM_AGENT_SECONDS", "22")),
    "training": int(os.environ.get("SIM_TRAIN_SECONDS", "40")),
}
SIM_RESIDENT_SECONDS = int(os.environ.get("SIM_RESIDENT_SECONDS", "12"))


class ServiceError(Exception):
    def __init__(self, message, status=400, code=None, detail=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.detail = detail or {}


# ---------------------------------------------------------------------------
# 配额视图
# ---------------------------------------------------------------------------
def oversell_config(conn):
    ratio = float(conn.execute("SELECT value FROM config WHERE key='oversell_ratio'").fetchone()["value"])
    reserved = float(conn.execute("SELECT value FROM config WHERE key='reserved_percent'").fetchone()["value"])
    return ratio, reserved


def quota_view(conn):
    ratio, reserved = oversell_config(conn)
    rows = conn.execute(
        """SELECT q.gpu_type, q.total, q.used, q.locked, (q.total-q.used-q.locked) AS available,
                  COALESCE((SELECT sum(aq.limit_total) FROM app_quota aq
                            WHERE aq.gpu_type=q.gpu_type AND aq.state IN ('active','notifying')),0) AS credit_used,
                  (SELECT count(*) FROM gpu_device d WHERE d.gpu_type=q.gpu_type AND d.state='healthy') AS healthy_devices
           FROM quota q ORDER BY q.gpu_type"""
    ).fetchall()
    for r in rows:
        cap = r["total"] * (1 - reserved / 100.0) * ratio
        r["credit_capacity"] = round(cap, 2)
        r["credit_available"] = round(cap - r["credit_used"], 2)
        r["credit_percent"] = round((r["credit_used"] / cap * 100) if cap > 0 else 0, 1)
    return {"oversell_ratio": ratio, "reserved_percent": reserved,
            "last_modified_by": conn.execute("SELECT updated_by FROM config WHERE key='oversell_ratio'").fetchone()["updated_by"],
            "rows": rows}


def app_quota_rows(conn, app_id=None, owner_id=None):
    sql = """SELECT aq.*, a.name AS app_name, a.type AS app_type, a.sec_level, a.owner_id, a.dept_id,
                    a.state AS app_state, (aq.limit_total - aq.used) AS available
             FROM app_quota aq JOIN app a ON a.id=aq.app_id WHERE 1=1"""
    params = []
    if app_id is not None:
        sql += " AND aq.app_id=%s"
        params.append(app_id)
    if owner_id is not None:
        sql += " AND a.owner_id=%s"
        params.append(owner_id)
    sql += " ORDER BY aq.app_id, aq.gpu_type"
    rows = conn.execute(sql, params).fetchall()
    for r in rows:
        r["valid_from"] = r["valid_from"].isoformat() if r["valid_from"] else None
        r["valid_until"] = r["valid_until"].isoformat() if r["valid_until"] else None
    return rows


# ---------------------------------------------------------------------------
# 任务与配额事务
# ---------------------------------------------------------------------------
def _task_duration_sec(task_type, duration_sec=0):
    if duration_sec and duration_sec > 0:
        return int(duration_sec)
    return SIM_SECONDS.get(task_type, 15)


def _choose_gpu_type(conn, app, task_type, required_gpu):
    rows = conn.execute(
        "SELECT * FROM app_quota WHERE app_id=%s AND state='active' ORDER BY gpu_type", (app["id"],)).fetchall()
    if not rows:
        raise ServiceError("该应用尚未获得生效的算力配额，请先在「算力申请」提交申请", 409, "APP_NO_QUOTA")
    if app["sec_level"] == "秘密":
        domestic = [r for r in rows if r["gpu_type"] in DOMESTIC_GPU]
        if domestic:
            rows = domestic
    for r in rows:
        if r["limit_total"] - r["used"] >= required_gpu:
            return r["gpu_type"]
    return rows[0]["gpu_type"]


def _try_lock(conn, task):
    """双重校验事务的核心：应用上限 + 物理余量均满足才锁定。返回 ('OK'|'APP_QUOTA'|'PHYSICAL'|'APP_FROZEN', msg)。"""
    n = task["required_gpu"]
    aq = conn.execute(
        "SELECT * FROM app_quota WHERE app_id=%s AND gpu_type=%s FOR UPDATE",
        (task["app_id"], task["gpu_type"]),
    ).fetchone()
    if not aq or aq["state"] != "active":
        return "APP_FROZEN", "应用配额未处于生效状态"
    if aq["limit_total"] - aq["used"] < n:
        return "APP_QUOTA", "应用配额上限不足"
    q = conn.execute("SELECT * FROM quota WHERE gpu_type=%s FOR UPDATE", (task["gpu_type"],)).fetchone()
    if not q or q["total"] - q["used"] - q["locked"] < n:
        return "PHYSICAL", "物理资源池余量不足"
    conn.execute("UPDATE app_quota SET used=used+%s WHERE id=%s", (n, aq["id"]))
    conn.execute("UPDATE quota SET locked=locked+%s, updated_at=NOW() WHERE gpu_type=%s", (n, task["gpu_type"]))
    conn.execute("UPDATE task SET state='QUOTA_LOCKED' WHERE id=%s", (task["id"],))
    audit(conn, f"user:{task['user_id']}", "LOCK_QUOTA", task["id"],
          {"app_id": task["app_id"], "gpu_type": task["gpu_type"], "n": n})
    return "OK", None


def _enqueue(conn, task, scope):
    conn.execute(
        """INSERT INTO task_queue(task_id, app_id, user_id, dept_id, task_type, required_gpu, gpu_type, status, queue_scope)
           VALUES (%s,%s,%s,%s,%s,%s,%s,'WAITING',%s)
           ON CONFLICT (task_id) DO UPDATE SET status='WAITING', queue_scope=EXCLUDED.queue_scope, enqueue_at=NOW()""",
        (task["id"], task["app_id"], task["user_id"], task["dept_id"], task["task_type"],
         task["required_gpu"], task["gpu_type"], scope),
    )


def create_task(conn, user, app_id, task_type, prompt="", logical_model=None, required_gpu=1, duration_sec=0):
    if task_type not in TASK_TYPES:
        raise ServiceError("不支持的任务类型", 400, "BAD_TASK_TYPE")
    app = conn.execute("SELECT * FROM app WHERE id=%s FOR UPDATE", (app_id,)).fetchone()
    if not app:
        raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
    if app["state"] != "active":
        raise ServiceError("应用已停用或归档", 409, "APP_INACTIVE")
    if user["role"] != "admin" and app["owner_id"] != user["id"]:
        raise ServiceError("只能以本人负责的应用提交任务", 403, "FORBIDDEN")
    if task_type != "training":
        if not logical_model:
            raise ServiceError("请选择逻辑模型", 400, "MODEL_REQUIRED")
        rule = conn.execute("SELECT * FROM route_rule WHERE logical_model=%s AND enabled", (logical_model,)).fetchone()
        if not rule:
            raise ServiceError("逻辑模型不存在或未启用", 404, "MODEL_NOT_FOUND")
        if clearance_of(app["sec_level"]) > rule["max_clearance"]:
            raise ServiceError("应用密级高于该逻辑模型允许的上限", 403, "CLEARANCE_DENIED")
    required_gpu = max(1, int(required_gpu or 1))
    gpu_type = _choose_gpu_type(conn, app, task_type, required_gpu)
    dur = _task_duration_sec(task_type, duration_sec)
    task = conn.execute(
        """INSERT INTO task(user_id, app_id, dept_id, task_type, required_gpu, gpu_type, duration_min, duration_sec,
                            state, prompt, logical_model)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'SUBMITTED',%s,%s) RETURNING *""",
        (user["id"], app["id"], app["dept_id"], task_type, required_gpu, gpu_type,
         max(1, round(dur / 60)), dur, prompt, logical_model),
    ).fetchone()
    conn.execute("UPDATE task SET state='PENDING' WHERE id=%s", (task["id"],))
    task["state"] = "PENDING"
    result, msg = _try_lock(conn, task)
    if result == "OK":
        task["state"] = "QUOTA_LOCKED"
    elif result == "APP_FROZEN":
        raise ServiceError("应用配额已冻结或回收中，暂不能提交任务", 409, "APP_QUOTA_FROZEN")
    else:
        scope = "app" if result == "APP_QUOTA" else "global"
        _enqueue(conn, task, scope)
    audit(conn, user["username"], "SUBMIT_TASK", task["id"],
          {"app": app["name"], "task_type": task_type, "gpu_type": gpu_type, "queued": task["state"] == "PENDING"})
    return get_task(conn, task["id"])


def get_task(conn, task_id):
    row = conn.execute(
        """SELECT t.*, a.name AS app_name, u.display_name AS user_name,
                  (SELECT row_to_json(q) FROM task_queue q WHERE q.task_id=t.id ORDER BY q.id DESC LIMIT 1) AS queue
           FROM task t JOIN app a ON a.id=t.app_id JOIN users u ON u.id=t.user_id WHERE t.id=%s""",
        (task_id,),
    ).fetchone()
    if row is None:
        raise ServiceError("任务不存在", 404, "TASK_NOT_FOUND")
    return row


def _routed_model_for(conn, logical_model):
    if not logical_model:
        return None
    rule = conn.execute("SELECT * FROM route_rule WHERE logical_model=%s", (logical_model,)).fetchone()
    if not rule:
        return None
    for cand in rule["candidates"] or []:
        b = conn.execute("SELECT * FROM backend WHERE backend_id=%s", (cand.get("backend_id"),)).fetchone()
        if b:
            return b["model_name"]
    return None


def release_inflight(conn, task, new_state, error=None, allow_usage=True):
    """归还未进入/已进入 ACTIVE 的任务占用的配额，并结算用量。幂等由调用方控制状态。"""
    n = task["required_gpu"]
    if task["state"] in ("PROVISIONING", "ACTIVE"):
        conn.execute("UPDATE quota SET used=GREATEST(used-%s,0), updated_at=NOW() WHERE gpu_type=%s", (n, task["gpu_type"]))
        conn.execute("UPDATE app_quota SET used=GREATEST(used-%s,0) WHERE app_id=%s AND gpu_type=%s",
                     (n, task["app_id"], task["gpu_type"]))
        conn.execute("UPDATE allocation SET state='released' WHERE task_id=%s", (task["id"],))
    elif task["state"] == "QUOTA_LOCKED":
        conn.execute("UPDATE quota SET locked=GREATEST(locked-%s,0), updated_at=NOW() WHERE gpu_type=%s", (n, task["gpu_type"]))
        conn.execute("UPDATE app_quota SET used=GREATEST(used-%s,0) WHERE app_id=%s AND gpu_type=%s",
                     (n, task["app_id"], task["gpu_type"]))
    now = datetime.now()
    conn.execute("UPDATE task SET state=%s, error=%s, finished_at=%s WHERE id=%s",
                 (new_state, error, now, task["id"]))
    if allow_usage and new_state == "RELEASED" and task["started_at"]:
        elapsed = max(1, int((now - task["started_at"]).total_seconds()))
        _insert_usage(conn, task, elapsed, normal=True)
    audit(conn, "system", "RELEASE_TASK", task["id"], {"from": task["state"], "to": new_state, "error": error})
    task["state"] = new_state


def _insert_usage(conn, task, elapsed_sec, normal=True):
    is_llm = task["task_type"] in ("inference", "kb_qa", "agent")
    if is_llm:
        prompt_len = len(task["prompt"] or "")
        pt = 160 + prompt_len * 2 + (task["id"] * 13) % 90
        ct = 60 + (task["id"] * 37) % 140
        if not normal:  # 中断任务仅结算已产生的 token（按比例）
            ratio = min(1.0, elapsed_sec / max(1, task["duration_sec"] or 1))
            pt, ct = int(pt * ratio), int(ct * ratio)
    else:
        pt = ct = 0
    conn.execute(
        """INSERT INTO usage(task_id, app_id, user_id, dept_id, logical_model, routed_model, task_type,
                             prompt_tokens, completion_tokens, total_tokens, gpu_seconds, started_at, finished_at)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,NOW())""",
        (task["id"], task["app_id"], task["user_id"], task["dept_id"], task["logical_model"],
         _routed_model_for(conn, task["logical_model"]), task["task_type"], pt, ct, pt + ct,
         elapsed_sec * task["required_gpu"], task["started_at"]),
    )


def cancel_task(conn, task_id, user):
    task = conn.execute("SELECT * FROM task WHERE id=%s FOR UPDATE", (task_id,)).fetchone()
    if not task:
        raise ServiceError("任务不存在", 404, "TASK_NOT_FOUND")
    app = conn.execute("SELECT owner_id FROM app WHERE id=%s", (task["app_id"],)).fetchone()
    if user["role"] != "admin" and app["owner_id"] != user["id"] and task["user_id"] != user["id"]:
        raise ServiceError("无权取消该任务", 403, "FORBIDDEN")
    if task["state"] not in ("SUBMITTED", "PENDING", "QUOTA_LOCKED", "PROVISIONING", "ACTIVE"):
        raise ServiceError("当前状态不可取消", 409, "INVALID_STATE")
    conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE task_id=%s AND status='WAITING'", (task_id,))
    release_inflight(conn, task, "CANCELLED", "用户取消", allow_usage=False)
    task = conn.execute("SELECT * FROM task WHERE id=%s", (task_id,)).fetchone()
    return task


# ---------------------------------------------------------------------------
# 后台 worker：推进状态、扫描队列、完成任务、结算 draining
# ---------------------------------------------------------------------------
def worker_tick():
    with tx() as conn:
        now = datetime.now()
        # 1) 锁定 → 下发 → 运行
        for t in conn.execute("SELECT * FROM task WHERE state='QUOTA_LOCKED' ORDER BY id").fetchall():
            conn.execute("UPDATE task SET state='PROVISIONING' WHERE id=%s", (t["id"],))
            n = t["required_gpu"]
            req = {"gpu_type": t["gpu_type"], "gpus": n, "devicePlugin": "hami",
                   "resources": {f"hami.io/{'gpumemory' if t['gpu_type'] != 'A100' else 'nvidia.com/gpu'}": f"{n}卡切片"},
                   "selector": {"excludeFaulty": True}}
            conn.execute(
                """INSERT INTO allocation(task_id, pod_name, resource_request, state)
                   VALUES (%s,%s,%s,'bound')""",
                (t["id"], f"ai-task-{t['id']}-{uuid.uuid4().hex[:5]}", Jsonb(req)),
            )
            conn.execute(
                "UPDATE quota SET locked=GREATEST(locked-%s,0), used=used+%s, updated_at=NOW() WHERE gpu_type=%s",
                (n, n, t["gpu_type"]),
            )
            dur = t["duration_sec"] or t["duration_min"] * 60
            conn.execute(
                "UPDATE task SET state='ACTIVE', started_at=%s, finished_at=%s WHERE id=%s",
                (now, now + timedelta(seconds=dur), t["id"]),
            )
            audit(conn, "system", "TASK_ACTIVE", t["id"], {"gpu_type": t["gpu_type"], "seconds": dur})

        # 2) 到时释放
        for t in conn.execute("SELECT * FROM task WHERE state='ACTIVE' AND finished_at <= %s ORDER BY id", (now,)).fetchall():
            conn.execute("UPDATE task SET finished_at=NOW() WHERE id=%s", (t["id"],))
            release_inflight(conn, t, "RELEASED", None, allow_usage=True)

        # 3) 队列扫描（FIFO，先到先得）
        for item in conn.execute(
            """SELECT q.*, t.state AS task_state FROM task_queue q
               JOIN task t ON t.id=q.task_id WHERE q.status='WAITING' ORDER BY q.enqueue_at, q.id"""
        ).fetchall():
            task = conn.execute("SELECT * FROM task WHERE id=%s FOR UPDATE", (item["task_id"],)).fetchone()
            if task["state"] != "PENDING":
                conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE id=%s", (item["id"],))
                continue
            aq = conn.execute("SELECT state FROM app_quota WHERE app_id=%s AND gpu_type=%s",
                              (task["app_id"], task["gpu_type"])).fetchone()
            if not aq or aq["state"] != "active":
                # 配额冻结/回收：等待任务一并清理
                conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE id=%s", (item["id"],))
                conn.execute("UPDATE task SET state='CANCELLED', error='应用配额已冻结或回收，排队任务清理', finished_at=NOW() WHERE id=%s",
                             (task["id"],))
                audit(conn, "system", "CANCEL_QUEUED", task["id"], {"reason": "app_quota_not_active"})
                continue
            result, _ = _try_lock(conn, task)
            if result == "OK":
                conn.execute("UPDATE task_queue SET status='FULFILLED' WHERE id=%s", (item["id"],))
            elif result == "APP_FROZEN":
                conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE id=%s", (item["id"],))
                conn.execute("UPDATE task SET state='CANCELLED', error='应用配额不可用', finished_at=NOW() WHERE id=%s",
                             (task["id"],))

        # 4) 排空完成 → 回收生效（draining → expired）
        for aq in conn.execute("SELECT * FROM app_quota WHERE state='draining'").fetchall():
            inflight = conn.execute(
                """SELECT count(*) AS c FROM task WHERE app_id=%s AND gpu_type=%s
                   AND state IN ('QUOTA_LOCKED','PROVISIONING','ACTIVE')""",
                (aq["app_id"], aq["gpu_type"]),
            ).fetchone()["c"]
            if inflight == 0:
                conn.execute("UPDATE app_quota SET state='expired', used=0 WHERE id=%s", (aq["id"],))
                audit(conn, "system", "RECLAIM_DONE", aq["app_id"], {"gpu_type": aq["gpu_type"]})

        # 5) 有效期到期：到期未续期且无在途，到期回收
        today = date.today()
        for aq in conn.execute(
            "SELECT * FROM app_quota WHERE state IN ('active','notifying') AND valid_until < %s", (today,)
        ).fetchall():
            inflight = conn.execute(
                """SELECT count(*) AS c FROM task WHERE app_id=%s AND gpu_type=%s
                   AND state IN ('QUOTA_LOCKED','PROVISIONING','ACTIVE')""",
                (aq["app_id"], aq["gpu_type"]),
            ).fetchone()["c"]
            if inflight == 0:
                conn.execute("UPDATE app_quota SET state='expired', used=0 WHERE id=%s", (aq["id"],))
                audit(conn, "system", "QUOTA_EXPIRE", aq["app_id"], {"gpu_type": aq["gpu_type"]})

        # 6) 模型部署：deploying（尚无 backend）→ running
        for m in conn.execute("SELECT * FROM model WHERE status='deploying' AND backend_id IS NULL").fetchall():
            rule = conn.execute("SELECT * FROM route_rule WHERE logical_model=%s", (m["logical_model"],)).fetchone()
            max_clr = rule["max_clearance"] if rule else clearance_of(m["sec_level"])
            bid = f"{m['logical_model']}-{m['id']}-{uuid.uuid4().hex[:4]}"
            chip = {"vLLM": "NVIDIA", "MindIE": "昇腾"}.get(m["runtime"], "NVIDIA")
            conn.execute(
                """INSERT INTO backend(backend_id, model_name, chip_type, runtime, endpoint, max_clearance, health)
                   VALUES (%s,%s,%s,%s,%s,%s,'healthy')""",
                (bid, f"{m['name']}-{m['version']}", chip, m["runtime"],
                 f"http://{bid}.ai-tasks.svc:8000/v1", max_clr),
            )
            cands = [{"backend_id": bid, "priority": 9, "weight": 100}]
            if rule:
                existing = rule["candidates"] or []
                if not any(c.get("backend_id") == bid for c in existing):
                    existing.append(cands[0])
                conn.execute("UPDATE route_rule SET candidates=%s WHERE logical_model=%s",
                             (Jsonb(existing), m["logical_model"]))
            else:
                conn.execute(
                    """INSERT INTO route_rule(logical_model, task_type, max_clearance, candidates, fallback)
                       VALUES (%s,'all',%s,%s,'[]')""",
                    (m["logical_model"], max_clr, Jsonb(cands)),
                )
            conn.execute("UPDATE model SET status='running', backend_id=%s WHERE id=%s", (bid, m["id"]))
            audit(conn, "system", "MODEL_DEPLOY_DONE", m["id"], {"backend_id": bid})


# ---------------------------------------------------------------------------
# 硬件容量变化后：强制收敛在途任务，保证 used+locked <= total
# ---------------------------------------------------------------------------
def rebalance_after_capacity_drop(conn, gpu_type, reason):
    q = conn.execute("SELECT * FROM quota WHERE gpu_type=%s FOR UPDATE", (gpu_type,)).fetchone()
    if not q:
        return 0
    interrupted = 0
    while q["used"] + q["locked"] > q["total"]:
        t = conn.execute(
            """SELECT * FROM task WHERE gpu_type=%s AND state IN ('ACTIVE','PROVISIONING','QUOTA_LOCKED')
               ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE""",
            (gpu_type,),
        ).fetchone()
        if not t:
            break
        conn.execute("UPDATE task SET finished_at=NOW() WHERE id=%s", (t["id"],))
        if t["state"] in ("ACTIVE", "PROVISIONING"):
            elapsed = max(1, int((datetime.now() - t["started_at"]).total_seconds())) if t["started_at"] else 1
            release_inflight(conn, t, "INTERRUPTED", reason, allow_usage=False)
            if t["started_at"]:
                _insert_usage(conn, t, elapsed, normal=False)
        else:
            release_inflight(conn, t, "FAILED", reason, allow_usage=False)
        interrupted += 1
        q = conn.execute("SELECT * FROM quota WHERE gpu_type=%s FOR UPDATE", (gpu_type,)).fetchone()
    return interrupted


# ---------------------------------------------------------------------------
# 硬件对账：只自动发现/自动隔离；纳入、回池、下架由管理员确认
# ---------------------------------------------------------------------------
def _gpu_type_from_model(model_name):
    m = (model_name or "").upper()
    if "A100" in m or "NVIDIA" in m:
        return "A100"
    if "K100" in m or "HYGON" in m or "DCU" in m:
        return "K100_AI"
    if "ASCEND" in m or "910" in m:
        return "Ascend910B"
    if "MLU" in m or "CAMBRICON" in m:
        return "MLU370"
    return model_name or "UNKNOWN"


def _devices_as_inventory(base, timeout):
    """WebUI 库存可能漏掉只走设备清单的厂商（如 MLU），用 /api/v1/devices 补齐。"""
    try:
        r = httpx.get(base + "/api/v1/devices", timeout=timeout)
        r.raise_for_status()
        return (r.json() or {}).get("list") or []
    except Exception:
        return []


def fetch_inventory(timeout=4.0):
    base = os.environ.get("WEBUI_INTERNAL_URL", "http://host.docker.internal:3000").rstrip("/")
    try:
        r = httpx.get(base + "/api/v1/overview/inventory", timeout=timeout)
        r.raise_for_status()
        inv = r.json()
    except Exception as e:  # L4 保护规则：监控/库存源不可达时不摘卡
        return {"_error": str(e)}
    devs = inv.setdefault("devices", [])
    covered = {d.get("node") for d in devs}
    for d in _devices_as_inventory(base, timeout):
        node = d.get("nodeName")
        if not node or node in covered or not d.get("uuid"):
            continue
        devs.append({
            "node": node, "provider": d.get("vendor"), "deviceId": d.get("uuid"),
            "model": d.get("type"), "healthy": d.get("health", True),
        })
    return inv


def reconcile_tick():
    inv = fetch_inventory()
    if inv.get("_error"):
        return {"ok": False, "reason": "inventory unreachable: " + inv["_error"][:120]}
    devices = inv.get("devices") or []
    seen_refresh = []
    changed = []
    with tx() as conn:
        inv_by_uuid = {str(d.get("deviceId") or d.get("uuid")): d for d in devices if (d.get("deviceId") or d.get("uuid"))}
        inv_nodes = {d.get("node") for d in devices}
        # 更新心跳
        for name in inv_nodes:
            conn.execute("UPDATE gpu_node SET last_heartbeat=NOW() WHERE name=%s", (name,))
        # 1) 新设备/新节点 → pending（不自动纳入）
        for dev_uuid, d in inv_by_uuid.items():
            cur = conn.execute("SELECT * FROM gpu_device WHERE uuid=%s", (dev_uuid,)).fetchone()
            if cur:
                conn.execute("UPDATE gpu_device SET last_seen=NOW() WHERE id=%s", (cur["id"],))
                seen_refresh.append(cur["id"])
                if cur["state"] == "healthy" and d.get("healthy") is False:
                    conn.execute("UPDATE gpu_device SET state='suspect', fault_code='inventory health=false', fault_since=NOW() WHERE id=%s", (cur["id"],))
                    add_event(conn, "fault", node_id=cur["node_id"], device_id=cur["id"], detail={"code": "health=false", "level": "L1"})
                    changed.append({"uuid": dev_uuid, "to": "suspect"})
                if cur["state"] == "pending":
                    continue
                continue
            node_name = d.get("node") or "unknown"
            gpu_type = _gpu_type_from_model(d.get("model"))
            node = conn.execute("SELECT * FROM gpu_node WHERE name=%s", (node_name,)).fetchone()
            if not node:
                node = conn.execute(
                    """INSERT INTO gpu_node(name, gpu_type, state, last_heartbeat) VALUES (%s,%s,'pending',NOW()) RETURNING *""",
                    (node_name, gpu_type),
                ).fetchone()
                conn.execute("INSERT INTO quota(gpu_type, total) VALUES (%s,0) ON CONFLICT (gpu_type) DO NOTHING", (gpu_type,))
            idx_row = conn.execute("SELECT COALESCE(MAX(device_index),-1)+1 AS i FROM gpu_device WHERE node_id=%s", (node["id"],)).fetchone()
            dev = conn.execute(
                """INSERT INTO gpu_device(node_id, device_index, gpu_type, uuid, state, last_seen)
                   VALUES (%s,%s,%s,%s,'pending',NOW()) RETURNING *""",
                (node["id"], idx_row["i"], gpu_type, dev_uuid),
            ).fetchone()
            add_event(conn, "discover", node_id=node["id"], device_id=dev["id"],
                      detail={"node": node_name, "uuid": dev_uuid, "gpu_type": gpu_type})
            changed.append({"uuid": dev_uuid, "to": "pending", "node": node_name})
        # 2) 已纳管但消失的设备 → 自动隔离
        healthy = conn.execute(
            """SELECT d.*, n.name AS node_name, n.state AS node_state FROM gpu_device d
               JOIN gpu_node n ON n.id=d.node_id WHERE d.state='healthy'"""
        ).fetchall()
        affected = set()
        for d in healthy:
            if str(d["uuid"]) not in inv_by_uuid:
                conn.execute(
                    "UPDATE gpu_device SET state='isolated', fault_code=%s, fault_since=NOW() WHERE id=%s",
                    ("inventory missing" if d["node_name"] in inv_nodes else "node offline", d["id"]),
                )
                if d["node_name"] not in inv_nodes:
                    conn.execute("UPDATE gpu_node SET state='offline' WHERE id=%s", (d["node_id"],))
                    conn.execute("UPDATE gpu_device SET state='isolated', fault_since=NOW() WHERE node_id=%s AND state='healthy'", (d["node_id"],))
                add_event(conn, "isolate", node_id=d["node_id"], device_id=d["id"],
                          detail={"uuid": str(d["uuid"]), "reason": "reconcile_missing"})
                affected.add(d["gpu_type"])
                changed.append({"uuid": str(d["uuid"]), "to": "isolated"})
        for gt in affected:
            recompute_quota(conn, gt)
            rebalance_after_capacity_drop(conn, gt, "硬件对账发现设备失联，任务中断并归还配额")
    return {"ok": True, "devices_seen": len(devices), "changes": changed, "nodes": sorted(inv_nodes)}


# ---------------------------------------------------------------------------
# 模型路由
# ---------------------------------------------------------------------------
def resolve_backend(conn, logical_model, request_clearance):
    rule = conn.execute("SELECT * FROM route_rule WHERE logical_model=%s AND enabled", (logical_model,)).fetchone()
    if not rule:
        return None, "MODEL_NOT_FOUND", 404
    if request_clearance > rule["max_clearance"]:
        return None, "CLEARANCE_DENIED", 403
    ordered = sorted(rule["candidates"] or [], key=lambda c: c.get("priority", 99))
    ids = [c.get("backend_id") for c in ordered]
    ids += [x for x in (rule["fallback"] or []) if x not in ids]
    for bid in ids:
        b = conn.execute("SELECT * FROM backend WHERE backend_id=%s", (bid,)).fetchone()
        if b and b["health"] == "healthy" and request_clearance <= b["max_clearance"]:
            return b, None, 200
    return None, "NO_HEALTHY_BACKEND", 503

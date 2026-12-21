"""HeteroFleet AI Compute Platform · 控制面服务（FastAPI）。"""
import hashlib
import ipaddress
import json
import math
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, date
from urllib.parse import parse_qs, quote

import httpx
from fastapi import FastAPI, Header, Request, Depends
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import db
from db import tx, audit, add_event, recompute_quota, create_app_with_credential
from security import (new_app_key, new_app_secret, hash_secret, verify_secret,
                      mint_token, read_token, clearance_of, ip_allowed)
from services import (ServiceError, TASK_TYPES, TASK_TYPE_LABEL, quota_view, app_quota_rows,
                      create_task, get_task, cancel_task, worker_tick, reconcile_tick,
                      rebalance_after_capacity_drop, resolve_backend, oversell_config, fetch_inventory)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(os.path.dirname(BASE_DIR), "web")
WEBUI_URL = os.environ.get("WEBUI_INTERNAL_URL", "http://host.docker.internal:3000").rstrip("/")
WORKER_INTERVAL = float(os.environ.get("WORKER_INTERVAL", "2"))
RECONCILE_INTERVAL = float(os.environ.get("RECONCILE_INTERVAL", "30"))

_started = threading.Event()


def _worker_loop():
    while True:
        try:
            worker_tick()
        except Exception as e:  # noqa
            print("[worker] error:", e, flush=True)
        time.sleep(WORKER_INTERVAL)


def _reconcile_loop():
    time.sleep(3)
    while True:
        try:
            res = reconcile_tick()
            if not res.get("ok"):
                print("[reconcile] skipped:", res.get("reason"), flush=True)
        except Exception as e:  # noqa
            print("[reconcile] error:", e, flush=True)
        time.sleep(RECONCILE_INTERVAL)


@asynccontextmanager
async def lifespan(app: FastAPI):
    for i in range(30):
        try:
            db.init_db()
            break
        except Exception as e:
            print(f"[init] waiting db ({i}): {e}", flush=True)
            time.sleep(2)
    threading.Thread(target=_worker_loop, daemon=True).start()
    threading.Thread(target=_reconcile_loop, daemon=True).start()
    yield


app = FastAPI(title="HeteroFleet AI Compute Platform", version="2.12", lifespan=lifespan)


@app.exception_handler(ServiceError)
async def service_error_handler(request: Request, exc: ServiceError):
    return JSONResponse(status_code=exc.status,
                        content={"detail": {"message": exc.message, "code": exc.code, **exc.detail}})


# ---------------------------------------------------------------------------
# 本地联调鉴权桩：X-Role: admin|user，X-User: 用户名（生产替换为 OIDC）
# ---------------------------------------------------------------------------
def current_user(x_role: str = Header(default="user"), x_user: str = Header(default="zhangwei")):
    with db.conn_ctx() as conn:
        if x_role == "admin":
            row = conn.execute("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").fetchone()
        else:
            row = conn.execute("SELECT * FROM users WHERE username=%s", (x_user,)).fetchone()
            if not row:
                row = conn.execute("SELECT * FROM users WHERE username='zhangwei'").fetchone()
    if not row:
        raise ServiceError("用户不存在", 401, "UNAUTHENTICATED")
    return row


def require_admin(user=Depends(current_user)):
    if user["role"] != "admin":
        raise ServiceError("该操作仅管理员可用", 403, "FORBIDDEN")
    return user


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------
@app.get("/cp/me")
def me(user=Depends(current_user)):
    return user


@app.get("/cp/users")
def list_users(user=Depends(require_admin)):
    with db.conn_ctx() as conn:
        return conn.execute("SELECT * FROM users ORDER BY id").fetchall()


@app.get("/cp/quotas")
def quotas(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        return quota_view(conn)


@app.get("/cp/config/oversell-ratio")
def get_oversell(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        ratio, reserved = oversell_config(conn)
        row = conn.execute("SELECT updated_by, updated_at FROM config WHERE key='oversell_ratio'").fetchone()
        return {"oversell_ratio": ratio, "reserved_percent": reserved, **row}


@app.put("/cp/config/oversell-ratio")
def put_oversell(body: dict, admin=Depends(require_admin)):
    ratio = float(body.get("oversell_ratio"))
    reserved = float(body.get("reserved_percent", 12))
    if not (1.0 <= ratio <= 1.5):
        raise ServiceError("超卖系数须在 1.0–1.5 之间", 400, "BAD_RATIO")
    if not (5 <= reserved <= 20):
        raise ServiceError("系统冗余预留须在 5%–20% 之间", 400, "BAD_RESERVED")
    with tx() as conn:
        conn.execute("UPDATE config SET value=%s, updated_by=%s, updated_at=NOW() WHERE key='oversell_ratio'",
                     (str(ratio), admin["username"]))
        conn.execute("UPDATE config SET value=%s, updated_by=%s, updated_at=NOW() WHERE key='reserved_percent'",
                     (str(reserved), admin["username"]))
        audit(conn, admin["username"], "UPDATE_OVERSELL", "config", {"oversell_ratio": ratio, "reserved_percent": reserved})
    return {"oversell_ratio": ratio, "reserved_percent": reserved, "updated_by": admin["username"]}


# ---------------------------------------------------------------------------
# 业务应用与凭证
# ---------------------------------------------------------------------------
def _app_list(conn, user):
    sql = """SELECT a.*, u.display_name AS owner_name, u.username AS owner_username,
                    c.app_key, c.scopes, c.ip_whitelist, c.state AS credential_state,
                    c.rotated_at, c.created_at AS credential_created_at,
                    COALESCE((SELECT SUM(limit_total) FROM app_quota q WHERE q.app_id=a.id AND q.state IN ('active','notifying')),0) AS total_limit,
                    COALESCE((SELECT SUM(used) FROM app_quota q WHERE q.app_id=a.id AND q.state IN ('active','notifying')),0) AS total_used
             FROM app a JOIN users u ON u.id=a.owner_id LEFT JOIN app_credential c ON c.app_id=a.id"""
    params = []
    if user["role"] != "admin":
        sql += " WHERE a.owner_id=%s"
        params.append(user["id"])
    sql += " ORDER BY a.id"
    apps = conn.execute(sql, params).fetchall()
    for a in apps:
        a["quotas"] = conn.execute(
            """SELECT gpu_type, limit_total, reserved, used, state, valid_from, valid_until, id
               FROM app_quota WHERE app_id=%s ORDER BY gpu_type""", (a["id"],)).fetchall()
        for q in a["quotas"]:
            q["available"] = q["limit_total"] - q["used"]
            q["valid_from"] = q["valid_from"].isoformat() if q["valid_from"] else None
            q["valid_until"] = q["valid_until"].isoformat() if q["valid_until"] else None
        if a.get("rotated_at"):
            a["rotated_at"] = a["rotated_at"].isoformat()
    return apps


@app.get("/cp/apps")
def list_apps(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        return _app_list(conn, user)


@app.post("/cp/apps")
def create_app_route(body: dict, admin=Depends(require_admin)):
    name = (body.get("name") or "").strip()
    if not name:
        raise ServiceError("请填写应用名称", 400, "BAD_NAME")
    with tx() as conn:
        owner = conn.execute("SELECT * FROM users WHERE id=%s", (body.get("owner_id"),)).fetchone()
        if not owner:
            raise ServiceError("负责人不存在", 400, "BAD_OWNER")
        if conn.execute("SELECT 1 FROM app WHERE name=%s", (name,)).fetchone():
            raise ServiceError("应用名称已存在", 409, "APP_EXISTS")
        app_row, key, secret = create_app_with_credential(
            conn, name, owner["id"], body.get("type") or "external_system", body.get("dept_id") or owner["dept_id"],
            body.get("sec_level") or "内部", body.get("scopes") or "", body.get("ip_whitelist") or "")
        audit(conn, admin["username"], "CREATE_APP", app_row["id"], {"name": name})
    return {"app": app_row, "app_key": key, "app_secret": secret}


@app.put("/cp/apps/{app_id}")
def update_app(app_id: int, body: dict, admin=Depends(require_admin)):
    with tx() as conn:
        app_row = conn.execute("SELECT * FROM app WHERE id=%s", (app_id,)).fetchone()
        if not app_row:
            raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
        if body.get("name") and body["name"] != app_row["name"]:
            if conn.execute("SELECT 1 FROM app WHERE name=%s AND id<>%s", (body["name"], app_id)).fetchone():
                raise ServiceError("应用名称已存在", 409, "APP_EXISTS")
            conn.execute("UPDATE app SET name=%s WHERE id=%s", (body["name"], app_id))
        if "scopes" in body or "ip_whitelist" in body:
            conn.execute(
                """UPDATE app_credential SET scopes=COALESCE(%s,scopes), ip_whitelist=COALESCE(%s,ip_whitelist)
                   WHERE app_id=%s""",
                (body.get("scopes"), body.get("ip_whitelist"), app_id))
        audit(conn, admin["username"], "UPDATE_APP", app_id,
              {"scopes": body.get("scopes"), "ip_whitelist": body.get("ip_whitelist")})
    return {"ok": True}


@app.post("/cp/apps/{app_id}/credentials/reset")
def reset_secret(app_id: int, admin=Depends(require_admin)):
    with tx() as conn:
        cred = conn.execute("SELECT * FROM app_credential WHERE app_id=%s FOR UPDATE", (app_id,)).fetchone()
        if not cred:
            raise ServiceError("凭证不存在", 404, "CRED_NOT_FOUND")
        secret = new_app_secret()
        conn.execute("UPDATE app_credential SET secret_hash=%s, rotated_at=NOW(), state='active' WHERE app_id=%s",
                     (hash_secret(secret), app_id))
        conn.execute("UPDATE app_credential SET virtual_key_id=%s WHERE app_id=%s",
                     (f"vk-{app_id}-{uuid.uuid4().hex[:8]}", app_id))
        audit(conn, admin["username"], "RESET_APP_SECRET", app_id)
        key = cred["app_key"]
    return {"app_key": key, "app_secret": secret, "notice": "Secret 仅本次明文展示，旧密钥立即失效"}


@app.post("/cp/apps/{app_id}/disable")
def disable_app(app_id: int, admin=Depends(require_admin)):
    with tx() as conn:
        app_row = conn.execute("SELECT * FROM app WHERE id=%s FOR UPDATE", (app_id,)).fetchone()
        if not app_row:
            raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
        conn.execute("UPDATE app SET state='disabled' WHERE id=%s", (app_id,))
        conn.execute("UPDATE app_credential SET state='disabled' WHERE app_id=%s", (app_id,))
        conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE app_id=%s AND status='WAITING'", (app_id,))
        conn.execute("UPDATE task SET state='CANCELLED', error='应用已停用，排队任务清理', finished_at=NOW() WHERE app_id=%s AND state='PENDING'", (app_id,))
        closed = conn.execute(
            """UPDATE quota_request SET state='rejected', reviewer=%s, review_comment='应用已停用，申请自动关闭', reviewed_at=NOW()
               WHERE app_id=%s AND state='pending'""", (admin["username"], app_id)).rowcount
        for aq in conn.execute("SELECT * FROM app_quota WHERE app_id=%s AND state IN ('active','notifying','frozen')", (app_id,)).fetchall():
            conn.execute("UPDATE app_quota SET state='draining' WHERE id=%s", (aq["id"],))
            inflight = conn.execute(
                """SELECT count(*) AS c FROM task WHERE app_id=%s AND gpu_type=%s
                   AND state IN ('QUOTA_LOCKED','PROVISIONING','ACTIVE')""", (app_id, aq["gpu_type"])).fetchone()["c"]
            if inflight == 0:
                conn.execute("UPDATE app_quota SET state='expired', used=0 WHERE id=%s", (aq["id"],))
        audit(conn, admin["username"], "DISABLE_APP", app_id, {"closed_quota_requests": closed})
    return {"ok": True, "closed_requests": closed}


# ---------------------------------------------------------------------------
# 算力申请、审批、回收
# ---------------------------------------------------------------------------
@app.get("/cp/apps/{app_id}/quota")
def app_quota(app_id: int, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        app_row = conn.execute("SELECT * FROM app WHERE id=%s", (app_id,)).fetchone()
        if not app_row:
            raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
        if user["role"] != "admin" and app_row["owner_id"] != user["id"]:
            raise ServiceError("无权查看该应用配额", 403, "FORBIDDEN")
        return {"app": app_row, "quotas": app_quota_rows(conn, app_id=app_id),
                "requests": conn.execute("SELECT * FROM quota_request WHERE app_id=%s ORDER BY id DESC", (app_id,)).fetchall()}


@app.post("/cp/apps/{app_id}/quota-requests")
def submit_quota_request(app_id: int, body: dict, user=Depends(current_user)):
    gpu_type = body.get("gpu_type")
    try:
        limit_total = int(body.get("limit_total"))
        reserved = int(body.get("reserved") or 0)
        peak = int(body.get("peak_basis") or 0)
        months = int(body.get("valid_months") or 6)
    except (TypeError, ValueError):
        raise ServiceError("数值字段格式不正确", 400, "BAD_INPUT")
    if not gpu_type or limit_total <= 0 or reserved < 0 or reserved > limit_total or months <= 0:
        raise ServiceError("请检查卡型、申请额度、常驻保障与有效期", 400, "BAD_INPUT")
    with tx() as conn:
        app_row = conn.execute("SELECT * FROM app WHERE id=%s", (app_id,)).fetchone()
        if not app_row:
            raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
        if user["role"] != "admin" and app_row["owner_id"] != user["id"]:
            raise ServiceError("只能为本人负责的应用提交申请", 403, "FORBIDDEN")
        if app_row["state"] != "active":
            raise ServiceError("应用已停用或归档，不能申请算力", 409, "APP_INACTIVE")
        if not conn.execute("SELECT 1 FROM quota WHERE gpu_type=%s", (gpu_type,)).fetchone():
            raise ServiceError("卡型不存在", 400, "BAD_GPU_TYPE")
        if app_row["sec_level"] == "秘密" and gpu_type not in ("K100_AI", "Ascend910B", "MLU370"):
            raise ServiceError("秘密级应用只能申请国产卡分区（K100_AI / Ascend910B / MLU370）", 403, "CLEARANCE_DENIED")
        if app_row["type"] != "knowledge_base" and reserved > 0:
            raise ServiceError("仅知识库类应用可申报常驻保障额度", 400, "BAD_RESERVED")
        req = conn.execute(
            """INSERT INTO quota_request(app_id, gpu_type, limit_total, reserved, peak_basis, valid_months, purpose)
               VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
            (app_id, gpu_type, limit_total, reserved, peak, months, (body.get("purpose") or "")[:250]),
        ).fetchone()
        audit(conn, user["username"], "SUBMIT_QUOTA_REQUEST", req["id"], {"app": app_row["name"], "gpu_type": gpu_type, "limit": limit_total})
    return req


@app.get("/cp/approval/requests")
def approval_requests(state: str = None, admin=Depends(require_admin)):
    with db.conn_ctx() as conn:
        sql = """SELECT r.*, a.name AS app_name, a.type AS app_type, a.sec_level, a.state AS app_state, u.display_name AS owner_name, u.username AS owner_username
                 FROM quota_request r JOIN app a ON a.id=r.app_id JOIN users u ON u.id=a.owner_id WHERE 1=1"""
        params = []
        if state:
            sql += " AND r.state=%s"
            params.append(state)
        sql += " ORDER BY r.created_at DESC, r.id DESC"
        return conn.execute(sql, params).fetchall()


@app.post("/cp/approval/requests/{req_id}/approve")
def approve_quota(req_id: int, body: dict = None, admin=Depends(require_admin)):
    body = body or {}
    with tx() as conn:
        req = conn.execute("SELECT * FROM quota_request WHERE id=%s FOR UPDATE", (req_id,)).fetchone()
        if not req:
            raise ServiceError("申请不存在", 404, "REQ_NOT_FOUND")
        if req["state"] != "pending":
            raise ServiceError("该申请已处理", 409, "REQ_HANDLED")
        app_row = conn.execute("SELECT * FROM app WHERE id=%s", (req["app_id"],)).fetchone()
        if not app_row or app_row["state"] != "active":
            raise ServiceError("应用已停用或归档，不能通过该算力申请，请驳回", 409, "APP_INACTIVE")
        if app_row["sec_level"] == "秘密" and req["gpu_type"] not in ("K100_AI", "Ascend910B", "MLU370"):
            raise ServiceError("秘密级应用只能使用国产卡分区", 403, "CLEARANCE_DENIED")
        ratio, reserved_pct = oversell_config(conn)
        q = conn.execute("SELECT * FROM quota WHERE gpu_type=%s", (req["gpu_type"],)).fetchone()
        existing = conn.execute("SELECT * FROM app_quota WHERE app_id=%s AND gpu_type=%s FOR UPDATE",
                                (req["app_id"], req["gpu_type"])).fetchone()
        sum_other = conn.execute(
            """SELECT COALESCE(SUM(limit_total),0) AS s FROM app_quota
               WHERE gpu_type=%s AND state IN ('active','notifying') AND app_id<>%s""",
            (req["gpu_type"], req["app_id"])).fetchone()["s"]
        capacity = q["total"] * (1 - reserved_pct / 100.0) * ratio
        new_sum = sum_other + req["limit_total"]
        old_limit = existing["limit_total"] if existing and existing["state"] in ("active", "notifying") else 0
        if req["limit_total"] > old_limit and new_sum > capacity + 1e-9:
            raise ServiceError(
                f"超过授信上限：{req['gpu_type']} 审批上限合计 {new_sum} 卡，超过当前可授信 {round(capacity, 2)} 卡"
                f"（健康总量 {q['total']} × (1-{reserved_pct}%) × 系数 {ratio}）",
                409, "OVERSELL_EXCEEDED",
                {"capacity": round(capacity, 2), "sum_after": new_sum, "total": q["total"]})
        valid_until = date.today() + timedelta(days=int(req["valid_months"]) * 30)
        if existing:
            conn.execute(
                """UPDATE app_quota SET limit_total=%s, reserved=%s, valid_from=CURRENT_DATE, valid_until=%s, state='active'
                   WHERE id=%s""",
                (req["limit_total"], req["reserved"], valid_until, existing["id"]))
        else:
            conn.execute(
                """INSERT INTO app_quota(app_id, gpu_type, limit_total, reserved, used, valid_until, state)
                   VALUES (%s,%s,%s,%s,0,%s,'active')""",
                (req["app_id"], req["gpu_type"], req["limit_total"], req["reserved"], valid_until))
        conn.execute(
            "UPDATE quota_request SET state='approved', reviewer=%s, review_comment=%s, reviewed_at=NOW() WHERE id=%s",
            (admin["username"], (body.get("comment") or "")[:250], req_id))
        audit(conn, admin["username"], "APPROVE_QUOTA", req_id,
              {"app": app_row["name"], "gpu_type": req["gpu_type"], "limit_total": req["limit_total"], "capacity": round(capacity, 2)})
    return {"ok": True}


@app.post("/cp/approval/requests/{req_id}/reject")
def reject_quota(req_id: int, body: dict, admin=Depends(require_admin)):
    comment = (body.get("comment") or "").strip()
    if not comment:
        raise ServiceError("驳回须填写审批意见", 400, "COMMENT_REQUIRED")
    with tx() as conn:
        req = conn.execute("SELECT * FROM quota_request WHERE id=%s FOR UPDATE", (req_id,)).fetchone()
        if not req or req["state"] != "pending":
            raise ServiceError("申请不存在或已处理", 409, "REQ_HANDLED")
        conn.execute("UPDATE quota_request SET state='rejected', reviewer=%s, review_comment=%s, reviewed_at=NOW() WHERE id=%s",
                     (admin["username"], comment[:250], req_id))
        audit(conn, admin["username"], "REJECT_QUOTA", req_id, {"comment": comment})
    return {"ok": True}


@app.post("/cp/apps/{app_id}/quota/reclaim")
def reclaim_quota(app_id: int, body: dict = None, admin=Depends(require_admin)):
    body = body or {}
    with tx() as conn:
        app_row = conn.execute("SELECT * FROM app WHERE id=%s", (app_id,)).fetchone()
        if not app_row:
            raise ServiceError("应用不存在", 404, "APP_NOT_FOUND")
        sql = "SELECT * FROM app_quota WHERE app_id=%s AND state IN ('active','notifying','frozen')"
        params = [app_id]
        if body.get("gpu_type"):
            sql += " AND gpu_type=%s"
            params.append(body["gpu_type"])
        rows = conn.execute(sql + " FOR UPDATE", params).fetchall()
        if not rows:
            raise ServiceError("没有可收回的生效配额", 409, "NO_ACTIVE_QUOTA")
        for aq in rows:
            conn.execute("UPDATE app_quota SET state='draining' WHERE id=%s", (aq["id"],))
            conn.execute("UPDATE task_queue SET status='CANCELLED' WHERE app_id=%s AND gpu_type=%s AND status='WAITING'",
                         (app_id, aq["gpu_type"]))
            conn.execute(
                """UPDATE task SET state='CANCELLED', error='配额回收中，排队任务清理', finished_at=NOW()
                   WHERE app_id=%s AND gpu_type=%s AND state='PENDING'""", (app_id, aq["gpu_type"]))
            inflight = conn.execute(
                """SELECT count(*) AS c FROM task WHERE app_id=%s AND gpu_type=%s
                   AND state IN ('QUOTA_LOCKED','PROVISIONING','ACTIVE')""", (app_id, aq["gpu_type"])).fetchone()["c"]
            if inflight == 0:
                conn.execute("UPDATE app_quota SET state='expired', used=0 WHERE id=%s", (aq["id"],))
            audit(conn, admin["username"], "RECLAIM_QUOTA", app_id,
                  {"gpu_type": aq["gpu_type"], "inflight": inflight, "reason": body.get("reason") or "管理员收回"})
    return {"ok": True}


# ---------------------------------------------------------------------------
# 业务系统 API 接入申请
# ---------------------------------------------------------------------------
@app.get("/cp/app-applications")
def list_access_requests(state: str = None, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        sql = """SELECT r.*, u.display_name AS owner_name, u.username AS owner_username
                 FROM app_access_request r JOIN users u ON u.id=r.owner_id WHERE 1=1"""
        params = []
        if user["role"] != "admin":
            sql += " AND r.owner_id=%s"
            params.append(user["id"])
        if state:
            sql += " AND r.state=%s"
            params.append(state)
        sql += " ORDER BY r.created_at DESC, r.id DESC"
        return conn.execute(sql, params).fetchall()


@app.post("/cp/app-applications")
def submit_access_request(body: dict, user=Depends(current_user)):
    name = (body.get("app_name") or "").strip()
    if not name:
        raise ServiceError("请填写业务系统名称", 400, "BAD_NAME")
    with tx() as conn:
        if conn.execute("SELECT 1 FROM app WHERE name=%s", (name,)).fetchone():
            raise ServiceError("已存在同名业务应用", 409, "APP_EXISTS")
        req = conn.execute(
            """INSERT INTO app_access_request(app_name, app_type, owner_id, dept_id, sec_level, scopes, ip_whitelist, purpose)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
            (name, body.get("app_type") or "external_system", user["id"], user["dept_id"],
             body.get("sec_level") or "内部", body.get("scopes") or "", body.get("ip_whitelist") or "",
             (body.get("purpose") or "")[:250]),
        ).fetchone()
        audit(conn, user["username"], "SUBMIT_ACCESS_REQUEST", req["id"], {"app_name": name})
    return req


@app.post("/cp/app-applications/{req_id}/approve")
def approve_access_request(req_id: int, body: dict = None, admin=Depends(require_admin)):
    body = body or {}
    with tx() as conn:
        req = conn.execute("SELECT * FROM app_access_request WHERE id=%s FOR UPDATE", (req_id,)).fetchone()
        if not req or req["state"] != "pending":
            raise ServiceError("申请不存在或已处理", 409, "REQ_HANDLED")
        if conn.execute("SELECT 1 FROM app WHERE name=%s", (req["app_name"],)).fetchone():
            raise ServiceError("已存在同名业务应用，无法重复创建", 409, "APP_EXISTS")
        scopes = body.get("scopes") if body.get("scopes") is not None else req["scopes"]
        ip_white = body.get("ip_whitelist") if body.get("ip_whitelist") is not None else req["ip_whitelist"]
        app_row, key, secret = create_app_with_credential(
            conn, req["app_name"], req["owner_id"], req["app_type"], req["dept_id"], req["sec_level"], scopes, ip_white)
        conn.execute(
            "UPDATE app_access_request SET state='approved', scopes=%s, ip_whitelist=%s, reviewer=%s, review_comment=%s, reviewed_at=NOW() WHERE id=%s",
            (scopes, ip_white, admin["username"], (body.get("comment") or "")[:250], req_id))
        audit(conn, admin["username"], "APPROVE_ACCESS", req_id, {"app": req["app_name"], "scopes": scopes})
    return {"app": app_row, "app_key": key, "app_secret": secret,
            "notice": "AppSecret 仅本次明文展示，平台只保存哈希"}


@app.post("/cp/app-applications/{req_id}/reject")
def reject_access_request(req_id: int, body: dict, admin=Depends(require_admin)):
    comment = (body.get("comment") or "").strip()
    if not comment:
        raise ServiceError("驳回须填写审批意见", 400, "COMMENT_REQUIRED")
    with tx() as conn:
        req = conn.execute("SELECT * FROM app_access_request WHERE id=%s FOR UPDATE", (req_id,)).fetchone()
        if not req or req["state"] != "pending":
            raise ServiceError("申请不存在或已处理", 409, "REQ_HANDLED")
        conn.execute("UPDATE app_access_request SET state='rejected', reviewer=%s, review_comment=%s, reviewed_at=NOW() WHERE id=%s",
                     (admin["username"], comment[:250], req_id))
        audit(conn, admin["username"], "REJECT_ACCESS", req_id, {"comment": comment})
    return {"ok": True}


# ---------------------------------------------------------------------------
# 任务、队列、用量
# ---------------------------------------------------------------------------
@app.post("/cp/tasks")
def post_task(body: dict, user=Depends(current_user)):
    with tx() as conn:
        return create_task(conn, user, int(body.get("app_id") or 0), body.get("task_type") or "",
                           body.get("prompt") or "", body.get("logical_model"),
                           int(body.get("required_gpu") or 1), int(body.get("duration_sec") or 0))


@app.get("/cp/tasks")
def list_tasks(state: str = None, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        sql = """SELECT t.*, a.name AS app_name, u.display_name AS user_name,
                        (SELECT row_to_json(q) FROM task_queue q WHERE q.task_id=t.id ORDER BY q.id DESC LIMIT 1) AS queue
                 FROM task t JOIN app a ON a.id=t.app_id JOIN users u ON u.id=t.user_id WHERE 1=1"""
        params = []
        if user["role"] != "admin":
            sql += " AND (t.user_id=%s OR a.owner_id=%s)"
            params += [user["id"], user["id"]]
        if state:
            sql += " AND t.state=%s"
            params.append(state)
        sql += " ORDER BY t.id DESC LIMIT 200"
        rows = conn.execute(sql, params).fetchall()
        for r in rows:
            if r.get("queue") and isinstance(r["queue"], str):
                r["queue"] = json.loads(r["queue"])
        return rows


@app.get("/cp/tasks/{task_id}")
def task_detail(task_id: int, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        t = get_task(conn, task_id)
        app_row = conn.execute("SELECT owner_id FROM app WHERE id=%s", (t["app_id"],)).fetchone()
        if user["role"] != "admin" and app_row["owner_id"] != user["id"] and t["user_id"] != user["id"]:
            raise ServiceError("无权查看该任务", 403, "FORBIDDEN")
        t["allocation"] = conn.execute("SELECT * FROM allocation WHERE task_id=%s ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
        return t


@app.post("/cp/tasks/{task_id}/cancel")
def post_cancel(task_id: int, user=Depends(current_user)):
    with tx() as conn:
        return cancel_task(conn, task_id, user)


@app.get("/cp/queues")
def queues(admin=Depends(require_admin)):
    with db.conn_ctx() as conn:
        return conn.execute(
            """SELECT q.*, a.name AS app_name, u.display_name AS user_name
               FROM task_queue q JOIN app a ON a.id=q.app_id JOIN users u ON u.id=q.user_id
               WHERE q.status='WAITING' ORDER BY q.queue_scope, q.enqueue_at, q.id""").fetchall()


@app.get("/cp/usage")
def usage_list(app_id: int = None, task_type: str = None, limit: int = 100, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        sql = """SELECT g.*, a.name AS app_name FROM usage g LEFT JOIN app a ON a.id=g.app_id WHERE 1=1"""
        params = []
        if user["role"] != "admin":
            sql += " AND a.owner_id=%s"
            params.append(user["id"])
        if app_id:
            sql += " AND g.app_id=%s"
            params.append(app_id)
        if task_type:
            sql += " AND g.task_type=%s"
            params.append(task_type)
        sql += " ORDER BY g.finished_at DESC, g.id DESC LIMIT %s"
        params.append(min(int(limit), 500))
        return conn.execute(sql, params).fetchall()


@app.get("/cp/usage/summary")
def usage_summary(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        where, params = "", []
        if user["role"] != "admin":
            where = "WHERE a.owner_id=%s"
            params = [user["id"]]
        base = f"""FROM usage g LEFT JOIN app a ON a.id=g.app_id {where}"""
        tot = conn.execute(
            f"""SELECT COALESCE(SUM(g.total_tokens),0) AS total_tokens, COALESCE(SUM(g.prompt_tokens),0) AS prompt_tokens,
                       COALESCE(SUM(g.completion_tokens),0) AS completion_tokens, COALESCE(SUM(g.gpu_seconds),0) AS gpu_seconds,
                       count(*) AS calls {base}""", params).fetchone()
        by_type = conn.execute(
            f"""SELECT g.task_type, COALESCE(SUM(g.total_tokens),0) AS tokens, COALESCE(SUM(g.gpu_seconds),0) AS gpu_seconds,
                       count(*) AS calls {base} GROUP BY g.task_type ORDER BY tokens DESC""", params).fetchall()
        by_app = conn.execute(
            f"""SELECT g.app_id, a.name AS app_name, a.type AS app_type, COALESCE(SUM(g.total_tokens),0) AS tokens,
                       COALESCE(SUM(g.gpu_seconds),0) AS gpu_seconds, count(*) AS calls
                {base} GROUP BY g.app_id, a.name, a.type ORDER BY tokens DESC""", params).fetchall()
        by_day = conn.execute(
            f"""SELECT to_char(g.finished_at, 'MM-DD') AS day, COALESCE(SUM(g.total_tokens),0) AS tokens,
                       COALESCE(SUM(g.gpu_seconds),0) AS gpu_seconds {base}
                GROUP BY 1 ORDER BY 1 DESC LIMIT 7""", params).fetchall()
    return {"totals": tot, "by_task_type": by_type, "by_app": by_app, "by_day": list(reversed(by_day))}


# ---------------------------------------------------------------------------
# 模型管理、部署、路由
# ---------------------------------------------------------------------------
@app.get("/cp/models")
def list_models(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        return conn.execute("SELECT * FROM model ORDER BY id").fetchall()


@app.post("/cp/models")
def register_model(body: dict, admin=Depends(require_admin)):
    name = (body.get("name") or "").strip()
    if not name or not body.get("logical_model"):
        raise ServiceError("请填写模型名称与逻辑模型名", 400, "BAD_INPUT")
    with tx() as conn:
        m = conn.execute(
            """INSERT INTO model(name, version, format, params, source, sec_level, logical_model, runtime, status)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'registered') RETURNING *""",
            (name, body.get("version") or "v1", body.get("format") or "safetensors", body.get("params") or "7B",
             body.get("source") or "preset", body.get("sec_level") or "内部", body["logical_model"],
             body.get("runtime") or "vLLM")).fetchone()
        audit(conn, admin["username"], "REGISTER_MODEL", m["id"], {"name": name, "logical_model": body["logical_model"]})
    return m


@app.post("/cp/models/{model_id}/deploy")
def deploy_model(model_id: int, body: dict = None, admin=Depends(require_admin)):
    body = body or {}
    with tx() as conn:
        m = conn.execute("SELECT * FROM model WHERE id=%s FOR UPDATE", (model_id,)).fetchone()
        if not m:
            raise ServiceError("模型不存在", 404, "MODEL_NOT_FOUND")
        if m["status"] in ("deploying", "running"):
            raise ServiceError("模型已处于部署或运行状态", 409, "MODEL_BUSY")
        logical = (body.get("logical_model") or m["logical_model"]).strip()
        runtime = body.get("runtime") or m["runtime"]
        sec = body.get("sec_level") or m["sec_level"]
        conn.execute("UPDATE model SET status='deploying', logical_model=%s, runtime=%s, sec_level=%s, backend_id=NULL, created_at=NOW() WHERE id=%s",
                     (logical, runtime, sec, model_id))
        audit(conn, admin["username"], "DEPLOY_MODEL", model_id, {"logical_model": logical, "runtime": runtime})
    return {"ok": True, "message": "部署已提交，约数秒后完成"}


@app.post("/cp/models/{model_id}/stop")
def stop_model(model_id: int, admin=Depends(require_admin)):
    with tx() as conn:
        m = conn.execute("SELECT * FROM model WHERE id=%s FOR UPDATE", (model_id,)).fetchone()
        if not m:
            raise ServiceError("模型不存在", 404, "MODEL_NOT_FOUND")
        if m["status"] == "stopped":
            raise ServiceError("模型已停止", 409, "MODEL_STOPPED")
        if m["backend_id"]:
            conn.execute("UPDATE backend SET health='offline' WHERE backend_id=%s", (m["backend_id"],))
        conn.execute("UPDATE model SET status='stopped' WHERE id=%s", (model_id,))
        audit(conn, admin["username"], "STOP_MODEL", model_id, {"backend_id": m["backend_id"]})
    return {"ok": True}


@app.get("/cp/routes")
def list_routes(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        rules = conn.execute("SELECT * FROM route_rule ORDER BY logical_model").fetchall()
        for r in rules:
            r["backend_views"] = conn.execute(
                """SELECT backend_id, model_name, chip_type, runtime, max_clearance, health FROM backend""").fetchall()
        return {"rules": rules, "backends": conn.execute("SELECT * FROM backend ORDER BY backend_id").fetchall()}


ROUTE_TASK_TYPES = ("all",) + tuple(TASK_TYPES)
LOGICAL_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$")


def _route_name(raw):
    lm = str(raw or "").strip()
    if not lm:
        raise ServiceError("请填写逻辑模型名", 400, "BAD_LOGICAL_MODEL")
    if not LOGICAL_MODEL_RE.match(lm):
        raise ServiceError("逻辑模型名需为 2–64 位字母、数字、点、下划线或连字符，且以字母或数字开头", 400, "BAD_LOGICAL_MODEL")
    return lm


def _route_candidates(conn, raw):
    if not isinstance(raw, list) or not raw:
        raise ServiceError("候选后端列表不能为空", 400, "BAD_CANDIDATES")
    out, seen = [], set()
    for c in raw:
        if not isinstance(c, dict):
            raise ServiceError("候选后端格式不正确", 400, "BAD_CANDIDATES")
        bid = str(c.get("backend_id") or "").strip()
        if not bid:
            raise ServiceError("请为每个候选行选择物理后端", 400, "BAD_CANDIDATES")
        if bid in seen:
            raise ServiceError(f"候选后端重复: {bid}", 400, "BAD_CANDIDATES")
        if not conn.execute("SELECT 1 FROM backend WHERE backend_id=%s", (bid,)).fetchone():
            raise ServiceError(f"候选后端不存在: {bid}", 400, "BAD_CANDIDATES")
        try:
            pri = int(c.get("priority", 1))
            weight = int(c.get("weight", 100))
        except (TypeError, ValueError):
            raise ServiceError("优先级与权重必须为整数", 400, "BAD_CANDIDATES")
        if not (1 <= pri <= 99):
            raise ServiceError("优先级取值范围 1–99", 400, "BAD_CANDIDATES")
        if not (1 <= weight <= 100):
            raise ServiceError("权重取值范围 1–100", 400, "BAD_CANDIDATES")
        seen.add(bid)
        out.append({"backend_id": bid, "priority": pri, "weight": weight})
    return out


def _route_fallback(conn, raw):
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ServiceError("fallback 链须为后端 ID 列表", 400, "BAD_FALLBACK")
    out = []
    for x in raw:
        bid = str(x or "").strip()
        if not bid:
            continue
        if not conn.execute("SELECT 1 FROM backend WHERE backend_id=%s", (bid,)).fetchone():
            raise ServiceError(f"fallback 后端不存在: {bid}", 400, "BAD_FALLBACK")
        if bid not in out:
            out.append(bid)
    return out


def _route_fields(conn, body, rule=None):
    task_type = str(body.get("task_type", rule["task_type"] if rule else "all") or "all").strip() or "all"
    if task_type not in ROUTE_TASK_TYPES:
        raise ServiceError("适用任务类型取值：all / inference / kb_qa / agent / training", 400, "BAD_TASK_TYPE")
    raw_clr = body.get("max_clearance", rule["max_clearance"] if rule else 2)
    try:
        max_clr = int(raw_clr)
    except (TypeError, ValueError):
        raise ServiceError("密级上限取值 1（内部）或 2（秘密）", 400, "BAD_CLEARANCE")
    if max_clr not in (1, 2):
        raise ServiceError("密级上限取值 1（内部）或 2（秘密）", 400, "BAD_CLEARANCE")
    cands = _route_candidates(conn, body.get("candidates"))
    fb = _route_fallback(conn, body.get("fallback", rule["fallback"] if rule else []))
    enabled = bool(body.get("enabled", rule["enabled"] if rule else True))
    return task_type, max_clr, cands, fb, enabled


@app.post("/cp/routes")
def create_route(body: dict, admin=Depends(require_admin)):
    lm = _route_name(body.get("logical_model"))
    with tx() as conn:
        if conn.execute("SELECT 1 FROM route_rule WHERE logical_model=%s", (lm,)).fetchone():
            raise ServiceError(f"逻辑模型名已存在: {lm}", 409, "ROUTE_EXISTS")
        task_type, max_clr, cands, fb, enabled = _route_fields(conn, body)
        conn.execute(
            "INSERT INTO route_rule(logical_model, task_type, max_clearance, candidates, fallback, enabled) VALUES (%s,%s,%s,%s,%s,%s)",
            (lm, task_type, max_clr, db.Jsonb(cands), db.Jsonb(fb), enabled))
        audit(conn, admin["username"], "CREATE_ROUTE", lm,
              {"task_type": task_type, "max_clearance": max_clr, "candidates": cands, "fallback": fb, "enabled": enabled})
    return {"ok": True, "logical_model": lm}


@app.put("/cp/routes/{logical_model}")
def update_route(logical_model: str, body: dict, admin=Depends(require_admin)):
    with tx() as conn:
        rule = conn.execute("SELECT * FROM route_rule WHERE logical_model=%s FOR UPDATE", (logical_model,)).fetchone()
        if not rule:
            raise ServiceError("路由规则不存在", 404, "ROUTE_NOT_FOUND")
        task_type, max_clr, cands, fb, enabled = _route_fields(conn, body, rule)
        conn.execute(
            "UPDATE route_rule SET task_type=%s, max_clearance=%s, candidates=%s, fallback=%s, enabled=%s WHERE logical_model=%s",
            (task_type, max_clr, db.Jsonb(cands), db.Jsonb(fb), enabled, logical_model))
        audit(conn, admin["username"], "UPDATE_ROUTE", logical_model,
              {"task_type": task_type, "max_clearance": max_clr, "candidates": cands, "fallback": fb, "enabled": enabled})
    return {"ok": True}


# ---------------------------------------------------------------------------
# 硬件资源台账与故障
# ---------------------------------------------------------------------------
@app.get("/cp/resources/nodes")
def resource_nodes(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        nodes = conn.execute("SELECT * FROM gpu_node ORDER BY name").fetchall()
        for n in nodes:
            st = conn.execute(
                """SELECT state, count(*) AS c FROM gpu_device WHERE node_id=%s GROUP BY state""", (n["id"],)).fetchall()
            n["device_states"] = {r["state"]: r["c"] for r in st}
            n["devices_total"] = sum(n["device_states"].values())
        return nodes


@app.get("/cp/resources/devices")
def resource_devices(state: str = None, gpu_type: str = None, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        sql = """SELECT d.*, n.name AS node_name, n.state AS node_state FROM gpu_device d
                 JOIN gpu_node n ON n.id=d.node_id WHERE 1=1"""
        params = []
        if state:
            sql += " AND d.state=%s"
            params.append(state)
        if gpu_type:
            sql += " AND d.gpu_type=%s"
            params.append(gpu_type)
        sql += " ORDER BY n.name, d.device_index"
        return conn.execute(sql, params).fetchall()


@app.get("/cp/resources/events")
def resource_events(limit: int = 60, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        rows = conn.execute(
            """SELECT e.*, n.name AS node_name FROM resource_event e LEFT JOIN gpu_node n ON n.id=e.node_id
               ORDER BY e.id DESC LIMIT %s""", (min(limit, 200),)).fetchall()
        return rows


def _node_action(node_name, action, admin, detail=None):
    with tx() as conn:
        node = conn.execute("SELECT * FROM gpu_node WHERE name=%s FOR UPDATE", (node_name,)).fetchone()
        if not node:
            raise ServiceError("节点不存在", 404, "NODE_NOT_FOUND")
        gt = node["gpu_type"]
        if action == "admit":
            if node["state"] != "pending":
                raise ServiceError("仅待验收（pending）节点可纳入资源池", 409, "INVALID_NODE_STATE")
            conn.execute("UPDATE gpu_node SET state='active', last_heartbeat=NOW() WHERE id=%s", (node["id"],))
            conn.execute("UPDATE gpu_device SET state='healthy', fault_code=NULL, fault_since=NULL, last_seen=NOW() WHERE node_id=%s AND state='pending'", (node["id"],))
            recompute_quota(conn, gt)
            add_event(conn, "admit", node_id=node["id"], detail={"node": node_name, "gpu_type": gt, **(detail or {})}, actor=admin["username"])
            audit(conn, admin["username"], "ADMIT_NODE", node_name)
            return {"ok": True}
        if action == "cordon":
            if node["state"] != "active":
                raise ServiceError("仅 active 节点可进入维护", 409, "INVALID_NODE_STATE")
            conn.execute("UPDATE gpu_node SET state='maintenance' WHERE id=%s", (node["id"],))
            n = conn.execute("UPDATE gpu_device SET state='maintenance', fault_code='node cordon', fault_since=NOW() WHERE node_id=%s AND state IN ('healthy','suspect','isolated')", (node["id"],)).rowcount
            recompute_quota(conn, gt)
            add_event(conn, "isolate", node_id=node["id"], detail={"node": node_name, "action": "cordon", "affected": n}, actor=admin["username"])
            interrupted = rebalance_after_capacity_drop(conn, gt, "节点维护，任务中断并归还配额")
            audit(conn, admin["username"], "CORDON_NODE", node_name, {"interrupted": interrupted})
            return {"ok": True, "interrupted": interrupted}
        if action == "relist":
            if node["state"] != "retired":
                raise ServiceError("仅已下架（retired）节点可重新上架", 409, "INVALID_NODE_STATE")
            inv = fetch_inventory()
            if inv.get("_error"):
                raise ServiceError("库存源不可达，无法确认该节点物理卡，暂不能上架", 503, "INVENTORY_UNAVAILABLE")
            live = {str(d.get("deviceId") or d.get("uuid"))
                    for d in (inv.get("devices") or []) if d.get("node") == node_name}
            rows = conn.execute("SELECT id, uuid FROM gpu_device WHERE node_id=%s AND state='retired'", (node["id"],)).fetchall()
            restore_ids = [r["id"] for r in rows if str(r["uuid"]) in live]
            if not restore_ids:
                raise ServiceError("库存中未发现该节点物理卡，无法上架", 409, "NO_DEVICES_IN_INVENTORY")
            conn.execute("UPDATE gpu_node SET state='active', removed_at=NULL, last_heartbeat=NOW() WHERE id=%s", (node["id"],))
            conn.execute("UPDATE gpu_device SET state='healthy', fault_code=NULL, fault_since=NULL, last_seen=NOW() WHERE id = ANY(%s::bigint[])", (restore_ids,))
            recompute_quota(conn, gt)
            n = len(restore_ids)
            skipped = len(rows) - n
            add_event(conn, "admit", node_id=node["id"],
                      detail={"node": node_name, "gpu_type": gt, "action": "relist", "restored": n, "skipped": skipped}, actor=admin["username"])
            audit(conn, admin["username"], "RELIST_NODE", node_name, {"restored": n, "skipped": skipped})
            return {"ok": True, "restored": n, "skipped": skipped}
        if action == "remove":
            if node["state"] == "retired":
                raise ServiceError("节点已退役", 409, "INVALID_NODE_STATE")
            conn.execute("UPDATE gpu_node SET state='retired', removed_at=NOW() WHERE id=%s", (node["id"],))
            conn.execute("UPDATE gpu_device SET state='retired', fault_since=COALESCE(fault_since,NOW()) WHERE node_id=%s AND state<>'retired'", (node["id"],))
            recompute_quota(conn, gt)
            add_event(conn, "remove", node_id=node["id"], detail={"node": node_name, "gpu_type": gt}, actor=admin["username"])
            interrupted = rebalance_after_capacity_drop(conn, gt, "节点下架，任务中断并归还配额")
            audit(conn, admin["username"], "REMOVE_NODE", node_name, {"interrupted": interrupted})
            return {"ok": True, "interrupted": interrupted}
    raise ServiceError("不支持的操作", 400)


@app.post("/cp/resources/nodes/{node_name}/admit")
def node_admit(node_name: str, admin=Depends(require_admin)):
    return _node_action(node_name, "admit", admin)


@app.post("/cp/resources/nodes/{node_name}/cordon")
def node_cordon(node_name: str, admin=Depends(require_admin)):
    return _node_action(node_name, "cordon", admin)


@app.post("/cp/resources/nodes/{node_name}/relist")
def node_relist(node_name: str, admin=Depends(require_admin)):
    return _node_action(node_name, "relist", admin)


@app.post("/cp/resources/nodes/{node_name}/remove")
def node_remove(node_name: str, admin=Depends(require_admin)):
    return _node_action(node_name, "remove", admin)


@app.post("/cp/resources/devices/{device_id}/isolate")
def device_isolate(device_id: int, body: dict = None, admin=Depends(require_admin)):
    with tx() as conn:
        d = conn.execute("SELECT * FROM gpu_device WHERE id=%s FOR UPDATE", (device_id,)).fetchone()
        if not d:
            raise ServiceError("设备不存在", 404, "DEVICE_NOT_FOUND")
        if d["state"] not in ("healthy", "suspect"):
            raise ServiceError("当前设备状态不可隔离", 409, "INVALID_DEVICE_STATE")
        conn.execute("UPDATE gpu_device SET state='isolated', fault_code=%s, fault_since=NOW() WHERE id=%s",
                     ((body or {}).get("fault_code") or "manual isolate", device_id))
        recompute_quota(conn, d["gpu_type"])
        add_event(conn, "isolate", node_id=d["node_id"], device_id=device_id,
                  detail={"uuid": str(d["uuid"]), "reason": "manual"}, actor=admin["username"])
        interrupted = rebalance_after_capacity_drop(conn, d["gpu_type"], "设备隔离，任务中断并归还配额")
        audit(conn, admin["username"], "ISOLATE_DEVICE", device_id, {"uuid": str(d["uuid"]), "interrupted": interrupted})
    return {"ok": True, "interrupted": interrupted}


@app.post("/cp/resources/devices/{device_id}/restore")
def device_restore(device_id: int, admin=Depends(require_admin)):
    with tx() as conn:
        d = conn.execute("SELECT * FROM gpu_device WHERE id=%s FOR UPDATE", (device_id,)).fetchone()
        if not d:
            raise ServiceError("设备不存在", 404, "DEVICE_NOT_FOUND")
        node = conn.execute("SELECT * FROM gpu_node WHERE id=%s", (d["node_id"],)).fetchone()
        if d["state"] == "healthy":
            raise ServiceError("设备已在资源池中", 409, "INVALID_DEVICE_STATE")
        if node["state"] != "active":
            raise ServiceError("节点未处于 active，请先恢复或重新纳入节点", 409, "INVALID_NODE_STATE")
        conn.execute("UPDATE gpu_device SET state='healthy', fault_code=NULL, fault_since=NULL, last_seen=NOW() WHERE id=%s", (device_id,))
        recompute_quota(conn, d["gpu_type"])
        add_event(conn, "restore", node_id=d["node_id"], device_id=device_id,
                  detail={"uuid": str(d["uuid"])}, actor=admin["username"])
        audit(conn, admin["username"], "RESTORE_DEVICE", device_id, {"uuid": str(d["uuid"])})
    return {"ok": True}


@app.post("/cp/resources/reconcile")
def trigger_reconcile(admin=Depends(require_admin)):
    res = reconcile_tick()
    with tx() as conn:
        audit(conn, admin["username"], "TRIGGER_RECONCILE", "resources", res)
    return res


# ---------------------------------------------------------------------------
# 知识库、Agent（数据面配置本地管理）
# ---------------------------------------------------------------------------
@app.get("/cp/knowledge-bases")
def list_kb(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        sql = """SELECT k.*, u.display_name AS owner_name FROM knowledge_base k
                 JOIN users u ON u.id=k.owner_id"""
        params = []
        if user["role"] != "admin":
            sql += " WHERE k.owner_id=%s"
            params.append(user["id"])
        return conn.execute(sql + " ORDER BY k.id", params).fetchall()


@app.post("/cp/knowledge-bases/{kb_id}/documents")
def add_kb_doc(kb_id: int, body: dict, user=Depends(current_user)):
    name = (body.get("name") or "").strip()
    if not name:
        raise ServiceError("请填写文档名称", 400, "BAD_NAME")
    with tx() as conn:
        kb = conn.execute("SELECT * FROM knowledge_base WHERE id=%s", (kb_id,)).fetchone()
        if not kb:
            raise ServiceError("知识库不存在", 404, "KB_NOT_FOUND")
        if user["role"] != "admin" and kb["owner_id"] != user["id"]:
            raise ServiceError("无权操作该知识库", 403, "FORBIDDEN")
        conn.execute("INSERT INTO kb_document(kb_id, name, sec_level) VALUES (%s,%s,%s)",
                     (kb_id, name, body.get("sec_level") or kb["sec_level"]))
        conn.execute("""UPDATE knowledge_base SET docs_count=docs_count+1, chunks_count=chunks_count+18, updated_at=NOW() WHERE id=%s""", (kb_id,))
        audit(conn, user["username"], "UPLOAD_KB_DOC", kb_id, {"name": name})
    return {"ok": True}


@app.post("/cp/knowledge-bases/{kb_id}/reindex")
def reindex_kb(kb_id: int, user=Depends(current_user)):
    with tx() as conn:
        kb = conn.execute("SELECT * FROM knowledge_base WHERE id=%s", (kb_id,)).fetchone()
        if not kb:
            raise ServiceError("知识库不存在", 404, "KB_NOT_FOUND")
        if user["role"] != "admin" and kb["owner_id"] != user["id"]:
            raise ServiceError("无权操作该知识库", 403, "FORBIDDEN")
        conn.execute("UPDATE knowledge_base SET status='ready', chunks_count=docs_count*18, updated_at=NOW() WHERE id=%s", (kb_id,))
        audit(conn, user["username"], "REINDEX_KB", kb_id)
    return {"ok": True, "message": "索引重建已提交（本地演示为即时完成）"}


@app.get("/cp/agents")
def list_agents(user=Depends(current_user)):
    with db.conn_ctx() as conn:
        if user["role"] == "admin":
            return conn.execute("SELECT * FROM agent ORDER BY id").fetchall()
        return conn.execute("SELECT * FROM agent WHERE owner_id=%s ORDER BY id", (user["id"],)).fetchall()


@app.get("/cp/agents/{agent_id}")
def get_agent(agent_id: int, user=Depends(current_user)):
    with db.conn_ctx() as conn:
        a = conn.execute("SELECT * FROM agent WHERE id=%s", (agent_id,)).fetchone()
        if not a:
            raise ServiceError("Agent 不存在", 404, "AGENT_NOT_FOUND")
        if user["role"] != "admin" and a["owner_id"] != user["id"]:
            raise ServiceError("无权查看该 Agent", 403, "FORBIDDEN")
        return a


@app.put("/cp/agents/{agent_id}")
def update_agent(agent_id: int, body: dict, user=Depends(current_user)):
    with tx() as conn:
        a = conn.execute("SELECT * FROM agent WHERE id=%s FOR UPDATE", (agent_id,)).fetchone()
        if not a:
            raise ServiceError("Agent 不存在", 404, "AGENT_NOT_FOUND")
        if user["role"] != "admin" and a["owner_id"] != user["id"]:
            raise ServiceError("无权修改该 Agent", 403, "FORBIDDEN")
        tools = body.get("tools", a["tools"])
        conn.execute("UPDATE agent SET prompt=%s, tools=%s, logical_model=%s WHERE id=%s",
                     (body.get("prompt", a["prompt"]), db.Jsonb(tools), body.get("logical_model", a["logical_model"]), agent_id))
        audit(conn, user["username"], "UPDATE_AGENT", agent_id)
    return {"ok": True}


@app.get("/cp/audit")
def audit_list(limit: int = 120, admin=Depends(require_admin)):
    with db.conn_ctx() as conn:
        return conn.execute("SELECT * FROM audit ORDER BY id DESC LIMIT %s", (min(limit, 500),)).fetchall()


# ---------------------------------------------------------------------------
# 对外开放 API：AppKey/AppSecret → access_token → OpenAI 兼容接口
# ---------------------------------------------------------------------------
async def _read_oauth(request: Request):
    ctype = request.headers.get("content-type", "")
    if "application/json" in ctype:
        try:
            return await request.json()
        except Exception:
            return {}
    form = await request.form()
    return dict(form)


def _client_ip(request: Request):
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else ""


@app.post("/v1/oauth/token")
async def oauth_token(request: Request):
    data = await _read_oauth(request)
    grant = data.get("grant_type") or "client_credentials"
    if grant != "client_credentials":
        return JSONResponse(status_code=400, content={"error": "unsupported_grant_type"})
    app_key = data.get("client_id") or data.get("app_key")
    app_secret = data.get("client_secret") or data.get("app_secret")
    if not app_key or not app_secret:
        return JSONResponse(status_code=400, content={"error": "invalid_request", "error_description": "缺少 app_key / app_secret"})
    ip = _client_ip(request)
    with tx() as conn:
        cred = conn.execute(
            """SELECT c.*, a.state AS app_state, a.name AS app_name FROM app_credential c
               JOIN app a ON a.id=c.app_id WHERE c.app_key=%s""", (app_key,)).fetchone()
        if not cred or cred["state"] != "active" or cred["app_state"] != "active" or not verify_secret(app_secret, cred["secret_hash"]):
            return JSONResponse(status_code=401, content={"error": "invalid_client", "error_description": "AppKey 或 AppSecret 无效，或应用已停用"})
        if not ip_allowed(ip, cred["ip_whitelist"]):
            audit(conn, cred["app_name"], "OAUTH_DENIED_IP", cred["app_id"], {"ip": ip}, result="fail")
            return JSONResponse(status_code=403, content={"error": "ip_not_allowed", "error_description": f"来源 IP {ip} 不在白名单内"})
        token = mint_token(cred["app_id"], app_key)
        audit(conn, cred["app_name"], "OAUTH_TOKEN", cred["app_id"], {"ip": ip})
    return {"access_token": token, "token_type": "bearer", "expires_in": 3600}


def api_client(request: Request, authorization: str = Header(default="")):
    token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
    payload = read_token(token) if token else None
    if not payload:
        raise ServiceError("缺少或无效的 access_token", 401, "INVALID_TOKEN")
    with db.conn_ctx() as conn:
        cred = conn.execute(
            """SELECT c.*, a.state AS app_state, a.name AS app_name, a.sec_level, a.owner_id, a.dept_id, a.type AS app_type
               FROM app_credential c JOIN app a ON a.id=c.app_id WHERE c.app_id=%s AND c.app_key=%s""",
            (payload.get("aid"), payload.get("ak"))).fetchone()
        if not cred or cred["state"] != "active" or cred["app_state"] != "active":
            raise ServiceError("凭证已失效或应用已停用", 401, "INVALID_TOKEN")
        if not ip_allowed(_client_ip(request), cred["ip_whitelist"]):
            raise ServiceError("来源 IP 不在白名单内", 403, "IP_NOT_ALLOWED")
    cred["scopes_list"] = [s.strip() for s in (cred["scopes"] or "").split(",") if s.strip()]
    return cred


@app.get("/v1/models")
def api_models(client=Depends(api_client)):
    with db.conn_ctx() as conn:
        rules = conn.execute("SELECT logical_model FROM route_rule WHERE enabled AND max_clearance >= %s",
                             (clearance_of(client["sec_level"]),)).fetchall()
    data = [{"id": r["logical_model"], "object": "model", "owned_by": "heterofleet"} for r in rules
            if r["logical_model"] in client["scopes_list"]]
    return {"object": "list", "data": data}


def _record_gateway_usage(conn, client, logical_model, routed_model, task_type, pt, ct):
    conn.execute(
        """INSERT INTO usage(task_id, app_id, user_id, dept_id, logical_model, routed_model, task_type,
                             prompt_tokens, completion_tokens, total_tokens, gpu_seconds, started_at, finished_at)
           VALUES (NULL,%s,%s,%s,%s,%s,%s,%s,%s,%s,0,NOW(),NOW())""",
        (client["app_id"], client["owner_id"], client["dept_id"], logical_model, routed_model,
         task_type, pt, ct, pt + ct))


@app.post("/v1/chat/completions")
def api_chat(body: dict, client=Depends(api_client)):
    model = body.get("model")
    if not model or model not in client["scopes_list"]:
        raise ServiceError("该应用未被授权调用此逻辑模型", 403, "SCOPE_DENIED")
    messages = body.get("messages") or []
    if not isinstance(messages, list) or not messages:
        raise ServiceError("messages 不能为空", 400, "BAD_REQUEST")
    clr = clearance_of(client["sec_level"])
    with tx() as conn:
        backend, err, status = resolve_backend(conn, model, clr)
        if not backend:
            raise ServiceError({"MODEL_NOT_FOUND": "逻辑模型不存在或未启用", "CLEARANCE_DENIED": "应用密级高于该模型上限",
                                "NO_HEALTHY_BACKEND": "无可用物理后端"}.get(err, err), status, err)
        text = " ".join(str(m.get("content") or "") for m in messages)
        pt = max(12, len(text) // 2 + 48)
        ct = 48 + (len(text) * 7) % 80
        _record_gateway_usage(conn, client, model, backend["model_name"], "inference", pt, ct)
        audit(conn, client["app_name"], "GATEWAY_CHAT", model, {"routed": backend["backend_id"], "tokens": pt + ct})
    content = (f"【本地联调】已收到并处理请求。逻辑模型 {model} 命中物理后端 {backend['backend_id']}"
               f"（{backend['model_name']} / {backend['runtime']}）。本环境未连接真实推理服务，返回为占位响应。")
    return {
        "id": "chatcmpl-" + uuid.uuid4().hex[:24], "object": "chat.completion", "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
    }


@app.post("/v1/embeddings")
def api_embeddings(body: dict, client=Depends(api_client)):
    model = body.get("model")
    if not model or model not in client["scopes_list"]:
        raise ServiceError("该应用未被授权调用此逻辑模型", 403, "SCOPE_DENIED")
    inp = body.get("input")
    texts = inp if isinstance(inp, list) else [inp or ""]
    with tx() as conn:
        backend, err, status = resolve_backend(conn, model, clearance_of(client["sec_level"]))
        if not backend:
            raise ServiceError("无可用物理后端", status, err or "NO_BACKEND")
        pt = max(4, sum(len(str(t)) for t in texts) // 2)
        _record_gateway_usage(conn, client, model, backend["model_name"], "inference", pt, 0)
    data = [{"object": "embedding", "index": i, "embedding": [round(((i + 1) * (j + 3) % 17) / 17.0, 4) for j in range(8)]}
            for i in range(len(texts))]
    return {"object": "list", "data": data, "model": model,
            "usage": {"prompt_tokens": pt, "total_tokens": pt}}


# ---------------------------------------------------------------------------
# 资源池监控快照：优先 HAMi-WebUI 实时 API，离线时回退平台本地台账（不依赖 localhost:3000）
# ---------------------------------------------------------------------------
# 卡型规格（取自 HAMi inventory 实测值，仅用于本地台账降级时展示容量，非实时遥测）
GPU_SPEC = {
    "A100": {"model": "NVIDIA A100-SXM4-80GB", "core": 100, "mem": 81920, "vgpu": 1},
    "NVIDIA A100-SXM4-80GB": {"model": "NVIDIA A100-SXM4-80GB", "core": 100, "mem": 81920, "vgpu": 1},
    "K100_AI": {"model": "K100_AI", "core": 100, "mem": 65536, "vgpu": 1},
    "Ascend910B": {"model": "Ascend910B", "core": 100, "mem": 65536, "vgpu": 4},
    "MLU370": {"model": "MLU370-X8", "core": 100, "mem": 6144, "vgpu": 10},
    "MLU370-X8": {"model": "MLU370-X8", "core": 100, "mem": 6144, "vgpu": 10},
}


def _hami_get(path, timeout=3.5):
    try:
        r = httpx.get(WEBUI_URL + path, timeout=timeout)
        if r.status_code == 200:
            return r.json()
    except Exception:
        pass
    return None


SIM_STATE_MAP = {"ACTIVE": "running", "PROVISIONING": "starting", "PENDING": "pending",
                 "QUOTA_LOCKED": "pending", "SUBMITTED": "pending", "FAILED": "failed",
                 "INTERRUPTED": "failed", "RELEASED": "completed", "CANCELLED": "completed",
                 "EXPIRED": "completed"}


def _sim_workload_items():
    """平台本地模拟任务 → 工作负载视图条目（含已完成的历史任务）。"""
    with db.conn_ctx() as conn:
        task_rows = conn.execute(
            """SELECT t.*, a.name AS app_name FROM task t
               LEFT JOIN app a ON a.id=t.app_id ORDER BY t.id DESC LIMIT 50"""
        ).fetchall()
        alloc_rows = conn.execute(
            "SELECT DISTINCT ON (task_id) * FROM allocation ORDER BY task_id, id DESC"
        ).fetchall()
        node_rows = conn.execute(
            "SELECT name, gpu_type FROM gpu_node WHERE state<>'retired' ORDER BY id"
        ).fetchall()
    by_type_node = {}
    for n in node_rows:
        by_type_node.setdefault(n["gpu_type"], n["name"])
    alloc_by_task = {a["task_id"]: a for a in alloc_rows}
    status_counts = {"running": 0, "starting": 0, "pending": 0, "failed": 0, "completed": 0}
    namespace_counts = {}
    items = []
    for t in task_rows:
        key = SIM_STATE_MAP.get(t["state"], "pending")
        status_counts[key] = status_counts.get(key, 0) + 1
        a = alloc_by_task.get(t["id"])
        ns = (a["namespace"] if a else None) or "ai-tasks"
        namespace_counts[ns] = namespace_counts.get(ns, 0) + 1
        items.append({
            "name": f"模拟任务 #{t['id']}", "taskId": t["id"],
            "appName": t["app_name"], "taskType": t["task_type"],
            "gpuType": t["gpu_type"], "podName": a["pod_name"] if a else None,
            "namespace": ns, "state": key, "taskState": t["state"],
            "node": by_type_node.get(t["gpu_type"]), "deviceCount": t["required_gpu"],
            "simulated": True,
            "createdAt": str(t["created_at"])[:19] if t["created_at"] else None,
        })
    return items, status_counts, namespace_counts


def _quota_allocation():
    with db.conn_ctx() as conn:
        q_rows = conn.execute("SELECT gpu_type, total, used, locked FROM quota ORDER BY gpu_type").fetchall()
    alloc_by_type = {}
    tot_cap = tot_use = 0
    for q in q_rows:
        cap, use = q["total"], q["used"] + q["locked"]
        tot_cap += cap; tot_use += use
        alloc_by_type[q["gpu_type"]] = {
            "total": cap, "used": use,
            "pct": round(use * 100.0 / cap, 1) if cap else 0,
        }
    return {"byType": alloc_by_type,
            "computePct": round(tot_use * 100.0 / tot_cap, 1) if tot_cap else 0}


def _ledger_snapshot():
    """HAMi 离线时的降级数据源：从平台自有台账构造结构，字段不造假（实时占用/温度/利用率留空）。"""
    with db.conn_ctx() as conn:
        node_rows = conn.execute("SELECT * FROM gpu_node WHERE state<>'retired' ORDER BY name").fetchall()
        dev_rows = conn.execute(
            """SELECT d.*, n.name AS node_name, n.state AS node_state FROM gpu_device d
               JOIN gpu_node n ON n.id=d.node_id WHERE d.state<>'retired' ORDER BY n.name, d.device_index"""
        ).fetchall()
        last_seen = conn.execute("SELECT max(last_seen) AS t FROM gpu_device").fetchone()

    by_node = {}
    for d in dev_rows:
        by_node.setdefault(d["node_id"], {})[d["state"]] = by_node.get(d["node_id"], {}).get(d["state"], 0) + 1

    nodes = []
    for n in node_rows:
        dev_states = by_node.get(n["id"], {})
        nodes.append({
            "name": n["name"], "ip": None,
            "ready": n["state"] not in ("offline", "retired", "maintenance"),
            "schedulable": n["state"] == "active",
            "types": [n["gpu_type"]], "cardCnt": sum(dev_states.values()),
            "osImage": None, "kubeletVersion": None, "architecture": None,
            "creationTimestamp": str(n["joined_at"])[:19] if n["joined_at"] else None,
            "providers": [],
        })

    devices = []
    for d in dev_rows:
        spec = GPU_SPEC.get(d["gpu_type"], {"model": d["gpu_type"], "core": 100, "mem": 0, "vgpu": 1})
        devices.append({
            "uuid": d["uuid"], "node": d["node_name"], "model": spec["model"],
            "health": d["state"] in ("healthy", "suspect"),
            "provider": None,
            "coreUsed": None, "coreTotal": spec["core"],
            "memoryUsed": None, "memoryTotal": spec["mem"],
            "vgpuUsed": None, "vgpuTotal": spec["vgpu"], "unconfigured": False,
        })

    by_model = {}
    for d in devices:
        by_model[d["model"]] = by_model.get(d["model"], 0) + 1
    models = [{"name": k, "count": v, "pct": round(v * 100.0 / len(devices), 1) if devices else 0}
              for k, v in sorted(by_model.items(), key=lambda kv: -kv[1])]

    items, status_counts, namespace_counts = _sim_workload_items()

    healthy = sum(1 for d in dev_rows if d["state"] in ("healthy", "suspect"))
    # 真实配额占用（来自控制面强一致账本，非实时遥测）
    alloc = _quota_allocation()
    return {
        "ok": True,
        "source": "local-ledger",
        "sourceLabel": "平台本地台账 · HAMi 对账",
        "allocation": alloc,
        "snapshotAt": str(last_seen["t"])[:19] if last_seen and last_seen["t"] else None,
        "summary": {
            "nodes": len(nodes), "readyNodes": sum(1 for n in nodes if n["ready"]),
            "schedulableNodes": sum(1 for n in nodes if n["schedulable"]),
            "devices": len(devices), "healthyDevices": healthy,
            "unhealthyDevices": len(devices) - healthy, "modelTypes": len(models),
            "workloads": status_counts["running"],
        },
        "nodes": nodes, "devices": devices, "models": models, "providers": [],
        "workloads": {"total": len(items), "statusCounts": status_counts,
                      "namespaceCounts": namespace_counts, "items": items},
    }


@app.get("/cp/monitor/snapshot")
def monitor_snapshot(user=Depends(current_user)):
    # 优先读取 HAMi-WebUI 实时数据，保证四个监控页内容与 HAMi-WebUI 原生一致；
    # WebUI 不可达时静默回退平台本地台账（L4 保护规则）。
    with db.conn_ctx() as conn:
        enrich = db.get_config(conn, "monitor.webui_enrich", "1")
    if enrich == "0":
        return _ledger_snapshot()
    inv = _hami_get("/api/v1/overview/inventory", timeout=2.5)
    if not inv or not inv.get("nodes"):
        return _ledger_snapshot()   # WebUI 不可达：静默回退台账
    nodes_raw = (_hami_get("/api/v1/nodes") or {}).get("list", [])
    devices_raw = (_hami_get("/api/v1/devices") or {}).get("list", [])
    wl_raw = _hami_get("/api/v1/workloads") or {}

    nodes = []
    for n in nodes_raw:
        nodes.append({
            "name": n.get("name"), "ip": n.get("ip"),
            "ready": bool(n.get("isReady")), "schedulable": bool(n.get("isSchedulable")),
            "types": n.get("type") or [], "cardCnt": n.get("cardCnt") or 0,
            "osImage": n.get("osImage"), "kubeletVersion": n.get("kubeletVersion"),
            "architecture": n.get("architecture"), "creationTimestamp": n.get("creationTimestamp"),
            "providers": n.get("providers") or [],
        })
    nodes.sort(key=lambda x: x["name"] or "")

    inv_health = {d.get("deviceId"): d.get("healthy") for d in inv.get("devices", [])}
    devices = []
    for d in devices_raw:
        uuid = d.get("uuid")
        h = d.get("health")
        if h is None:
            h = inv_health.get(uuid)
        devices.append({
            "uuid": uuid, "node": d.get("nodeName"), "model": d.get("type"),
            "health": (bool(h) if h is not None else None), "provider": d.get("vendor"),
            "coreUsed": d.get("coreUsed"), "coreTotal": d.get("coreTotal"),
            "coreUsedKnown": d.get("coreUsedKnown"),
            "memoryUsed": d.get("memoryUsed"), "memoryTotal": d.get("memoryTotal"),
            "vgpuUsed": d.get("vgpuUsed"), "vgpuTotal": d.get("vgpuTotal"),
            "mode": d.get("mode") or "",
            "unconfigured": bool(d.get("unconfigured")),
        })
    devices.sort(key=lambda x: (x["node"] or "", x["uuid"] or ""))

    # WebUI 库存对按容量发现的厂商（如 MLU）可能缺节点型号/卡数，用设备清单回填保持页面一致
    _dev_by_node = {}
    for _d in devices:
        if _d.get("node"):
            _dev_by_node.setdefault(_d["node"], []).append(_d)
    for _n in nodes:
        _ds = _dev_by_node.get(_n["name"]) or []
        if not _ds:
            continue
        if not _n["types"]:
            _n["types"] = sorted({x["model"] for x in _ds if x.get("model")})
        if not _n["cardCnt"]:
            _n["cardCnt"] = len(_ds)
        if not _n["providers"]:
            _n["providers"] = sorted({x["provider"] for x in _ds if x.get("provider")})

    by_model = {}
    for d in devices:
        by_model[d["model"] or "未知"] = by_model.get(d["model"] or "未知", 0) + 1
    total_dev = len(devices)
    models = [{"name": k, "count": v, "pct": round(v * 100.0 / total_dev, 1) if total_dev else 0}
              for k, v in sorted(by_model.items(), key=lambda kv: -kv[1])]

    by_prov = {}
    for n in nodes:
        for p in (n["providers"] or ["未知"]):
            by_prov[p] = by_prov.get(p, 0) + 1
    providers = [{"name": k, "count": v, "pct": round(v * 100.0 / len(nodes), 1) if nodes else 0}
                 for k, v in sorted(by_prov.items(), key=lambda kv: -kv[1])]

    # HAMi-WebUI 原生工作负载 → 平台统一条目
    wl_items = []
    for w in (wl_raw.get("items") or []):
        owner = w.get("owner") or {}
        alloc = w.get("allocated") or {}
        wn = w.get("nodes") or []
        raw_st = str(w.get("status") or "").lower()
        if raw_st in ("success", "running", "ready") or (w.get("readyPods") or 0) > 0:
            st = "running"
        elif raw_st in ("failed", "error", "abnormal"):
            st = "failed"
        else:
            st = "pending"
        mem = alloc.get("memoryMib")
        try:
            mem = int(mem) if mem not in (None, "") else None
        except Exception:
            mem = None
        wl_items.append({
            "name": owner.get("name") or w.get("name") or "—",
            "kind": owner.get("kind"), "namespace": w.get("namespace") or "default",
            "state": st, "rawStatus": raw_st,
            "node": wn[0].get("name") if wn else None,
            "deviceCount": alloc.get("cardCount") or 0,
            "computeCores": alloc.get("computeCores"), "coresKnown": alloc.get("coresKnown"),
            "memoryMib": mem, "pods": w.get("pods") or 0, "readyPods": w.get("readyPods") or 0,
            "simulated": False, "createdAt": w.get("createTime") or None,
        })
    # 追加平台本地模拟任务（历史任务同样可查）
    sim_items, _, _ = _sim_workload_items()
    all_items = wl_items + sim_items
    status_counts = {"running": 0, "starting": 0, "pending": 0, "failed": 0, "completed": 0}
    namespace_counts = {}
    namespace_memory = {}
    for it in all_items:
        st = it.get("state") or "pending"
        status_counts[st] = status_counts.get(st, 0) + 1
        ns = it.get("namespace") or "default"
        namespace_counts[ns] = namespace_counts.get(ns, 0) + 1
        if it.get("memoryMib"):
            namespace_memory[ns] = namespace_memory.get(ns, 0) + it["memoryMib"]
    workloads = {"total": len(all_items), "statusCounts": status_counts,
                 "namespaceCounts": namespace_counts, "namespaceMemoryMib": namespace_memory,
                 "items": all_items}

    summary = {
        "nodes": len(nodes), "readyNodes": sum(1 for n in nodes if n["ready"]),
        "schedulableNodes": sum(1 for n in nodes if n["schedulable"]),
        "devices": total_dev, "healthyDevices": sum(1 for d in devices if d["health"] is True),
        "unhealthyDevices": sum(1 for d in devices if d["health"] is False),
        "modelTypes": len(models), "workloads": status_counts["running"],
    }
    return {
        "ok": True, "source": "hami-live", "sourceLabel": "HAMi-WebUI 实时",
        "snapshotAt": inv.get("snapshotAt"),
        "allocation": _quota_allocation(),
        "summary": summary, "nodes": nodes, "devices": devices,
        "models": models, "providers": providers, "workloads": workloads,
    }


# ---------------------------------------------------------------------------
# HAMi-WebUI 同源内嵌反代（等价生产 frontend.basePath=/monitor/）
# ---------------------------------------------------------------------------
@app.api_route("/monitor", methods=["GET", "HEAD"])
def monitor_root():
    return RedirectResponse("/monitor/overview", status_code=302)


@app.api_route("/monitor/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])
async def monitor_proxy(path: str, request: Request):
    if not _started.is_set():
        pass
    url = f"{WEBUI_URL}/{path}"
    if request.url.query:
        url += "?" + request.url.query
    headers = {}
    for k in ("accept", "accept-language", "content-type", "authorization", "cookie"):
        if request.headers.get(k):
            headers[k] = request.headers[k]
    body = await request.body()
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.request(request.method, url, headers=headers, content=body, follow_redirects=False)
    except Exception as e:
        return Response(content=f"HAMi-WebUI 不可达: {e}", status_code=502, media_type="text/plain; charset=utf-8")
    ctype = r.headers.get("content-type", "application/octet-stream")
    content = r.content
    if "text/html" in ctype:
        html = content.decode("utf-8", "replace")
        html = html.replace('<base data-hami-webui-base href="/">', '<base data-hami-webui-base href="/monitor/">')
        html = html.replace('<base data-hami-webui-base href="">', '<base data-hami-webui-base href="/monitor/">')
        content = html.encode("utf-8")
    out_headers = {}
    if r.headers.get("location"):
        out_headers["location"] = r.headers["location"]
    if r.headers.get("content-disposition"):
        out_headers["content-disposition"] = r.headers["content-disposition"]
    return Response(content=content, status_code=r.status_code, media_type=ctype, headers=out_headers)


# ---------------------------------------------------------------------------
# 监控四页数据代理：原样转发 HAMi-WebUI /api/v1，供平台原生复刻页面使用
# ---------------------------------------------------------------------------
def _monitor_devices_by_node():
    raw = (_hami_get("/api/v1/devices") or {}).get("list", [])
    by_node = {}
    for d in raw:
        nm = d.get("nodeName")
        if nm:
            by_node.setdefault(nm, []).append(d)
    return by_node


def _node_metrics(ds, tel=None):
    """按节点下全部物理卡汇总：分配率 + 遥测均值（利用率/显存占用率）。"""
    tel = tel or {}
    ms = [_device_metrics(d, tel.get(str(d.get("uuid") or "")) or {}) for d in ds]
    n = len(ms) or 1
    cu = sum(_sim_num(d.get("coreUsed")) or 0.0 for d in ds)
    ct = sum(_sim_num(d.get("coreTotal")) or 0.0 for d in ds)
    mu = sum(_sim_num(d.get("memoryUsed")) or 0.0 for d in ds)
    mt = sum(_sim_num(d.get("memoryTotal")) or 0.0 for d in ds)
    comp_alloc = sum((_sim_num(d.get("coreUsed")) or 0.0) / (_sim_num(d.get("coreTotal")) or 1.0) for d in ds)
    return {
        "coreAllocationPercent": round(100.0 * cu / ct, 2) if ct > 0 else 0.0,
        "memoryAllocationPercent": round(100.0 * mu / mt, 2) if mt > 0 else 0.0,
        "computeUtilizationPercent": round(100.0 * sum(m["util"] for m in ms) / n, 2),
        "memoryUsagePercent": round(100.0 * sum(m["mem"] for m in ms) / n, 2),
        "summary": {
            "computeAllocatedRatio": round(comp_alloc, 4),
            "computeCapacityRatio": float(len(ds)),
            "memoryAllocatedBytes": mu * 1048576.0,
            "memoryCapacityBytes": mt * 1048576.0,
            "utilizationRatio": round(sum(m["util"] for m in ms) / n, 4),
            "memoryUsedBytes": round(sum(m["memUsed"] for m in ms), 2),
            "memoryPhysicalBytes": round(sum(m["memTotal"] for m in ms), 2),
        },
    }


def _enrich_node_devices(data, by_node):
    """节点列表：MLU 等节点缺型号/卡数时用设备清单补齐，并汇总节点级分配率与遥测利用率。"""
    items = data.get("list") or []
    tel = _device_telemetry_by_uuid([str(x.get("uuid") or "") for ds in by_node.values() for x in ds]) if items else {}
    for n in items:
        ds = by_node.get(n.get("name") or "")
        if not ds:
            continue
        if not n.get("type"):
            n["type"] = sorted({d.get("type") for d in ds if d.get("type")})
        if not n.get("cardCnt"):
            n["cardCnt"] = len(ds)
        if not n.get("providers"):
            n["providers"] = sorted({d.get("vendor") for d in ds if d.get("vendor")})
        mt = _node_metrics(ds, tel)
        for k in ("coreAllocationPercent", "memoryAllocationPercent", "computeUtilizationPercent", "memoryUsagePercent"):
            if n.get(k) is None:
                n[k] = mt[k]
    return data


def _enrich_node_detail(data, by_node):
    """节点详情：补齐型号/厂商与节点级 summary，供详情页资源概览与趋势展示。"""
    if not isinstance(data, dict) or data.get("code") or not data.get("name"):
        return data
    ds = by_node.get(data.get("name") or "") or []
    if not ds:
        return data
    tel = _device_telemetry_by_uuid([str(d.get("uuid") or "") for d in ds])
    if not data.get("type"):
        data["type"] = sorted({d.get("type") for d in ds if d.get("type")})
    if not data.get("providers"):
        data["providers"] = sorted({d.get("vendor") for d in ds if d.get("vendor")})
    if not data.get("cardCnt"):
        data["cardCnt"] = len(ds)
    data["summary"] = _node_metrics(ds, tel)["summary"]
    return data


_TELEMETRY_CACHE = {"at": 0.0, "by_uuid": {}}
_DEVICES_CACHE = {"at": 0.0, "list": []}


def _norm_dev_id(v):
    s = str(v or "")
    return s[4:] if s.startswith("HCU-") else s


def _sim_num(v):
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _device_telemetry_by_uuid(uuids, ttl=5.0):
    """单卡详情 /api/v1/device?id= 里的最近遥测（利用率 / 物理显存 / 温度 / 功耗），5s 缓存避免逐卡重复请求。"""
    now = time.time()
    cache = _TELEMETRY_CACHE
    if now - cache["at"] > ttl:
        cache["by_uuid"] = {}
        cache["at"] = now
    need = [u for u in dict.fromkeys(uuids) if u and u not in cache["by_uuid"]]
    if need:
        def _one(u):
            return u, _hami_get(f"/api/v1/device?id={quote(u)}", timeout=1.5) or {}
        try:
            with ThreadPoolExecutor(max_workers=8) as ex:
                for u, d in ex.map(_one, need):
                    cache["by_uuid"][u] = d
        except Exception:
            pass
    return {u: cache["by_uuid"].get(u) or {} for u in uuids}


def _sim_hash(*parts):
    """稳定伪随机 [0,1)：同一张卡/同一序列每次得到相同基线，避免刷新跳变。"""
    h = hashlib.md5("|".join(str(x) for x in parts).encode("utf-8")).digest()
    return int.from_bytes(h[:4], "big") / 4294967295.0


def _sim_baseline(key):
    """模拟卡遥测基线：算力利用率、显存占用率、温度、功耗（真实 exporter 缺失时使用）。"""
    u = 0.18 + 0.58 * _sim_hash(key, "util")
    m = max(0.12, min(0.92, u * 0.85 + 0.12 * (_sim_hash(key, "mem") - 0.5)))
    return {
        "util": u,
        "mem": m,
        "temp": 42.0 + 18.0 * _sim_hash(key, "temp"),
        "power": 75.0 + 120.0 * _sim_hash(key, "power"),
    }


def _sim_wave(base, ts, now, key, amp, period):
    """围绕基线缓慢波动；ts=now 时回到基线，保证趋势末端与当前快照一致。"""
    ph = 2 * math.pi * _sim_hash(key, "ph", period)
    return base + amp * (math.sin(2 * math.pi * (ts - now) / period + ph) - math.sin(ph))


def _sim_device_values(key, ts, now, tel=None):
    t = tel or {}
    b = _sim_baseline(key)
    u0 = _sim_num(t.get("utilizationRatio"))
    util_base = u0 if u0 is not None and 0 <= u0 <= 1 else b["util"]
    used, total = _sim_num(t.get("memoryUsedBytes")), _sim_num(t.get("memoryPhysicalBytes"))
    mem_base = used / total if used is not None and total and total > 0 and 0 <= used <= total else b["mem"]
    tp0, pw0 = _sim_num(t.get("temperatureCelsius")), _sim_num(t.get("powerWatts"))
    temp_base = tp0 if tp0 is not None and tp0 > 0 else b["temp"]
    power_base = pw0 if pw0 is not None and pw0 >= 0 else b["power"]
    util = _sim_wave(util_base, ts, now, key + "-u", 0.09, 1800) + _sim_wave(0.0, ts, now, key + "-u2", 0.03, 300)
    mem = _sim_wave(mem_base, ts, now, key + "-m", 0.07, 2400) + _sim_wave(0.0, ts, now, key + "-m2", 0.025, 420)
    temp = _sim_wave(temp_base, ts, now, key + "-t", 2.0, 1200)
    power = _sim_wave(power_base, ts, now, key + "-p", 8.0, 900)
    return {
        "util": max(0.0, min(0.99, util)),
        "mem": max(0.0, min(0.99, mem)),
        "temp": max(30.0, temp),
        "power": max(20.0, power),
    }


def _sim_all_devices(ttl=5.0):
    now = time.time()
    if now - _DEVICES_CACHE["at"] > ttl:
        data = _hami_get("/api/v1/devices") or {}
        _DEVICES_CACHE["list"] = data.get("list") or []
        _DEVICES_CACHE["at"] = now
    return _DEVICES_CACHE["list"]


def _device_metrics(d, tel=None):
    """返回单卡遥测快照：utilizationRatio、memoryUsageRatio、物理已用/总量、温度℃、功耗W。
    优先真实遥测（/api/v1/device），缺失时按稳定基线合成。"""
    key = str(d.get("uuid") or d.get("deviceId") or "")
    t = tel or {}
    b = _sim_baseline(key)
    util = _sim_num(t.get("utilizationRatio"))
    if util is None or util < 0:
        util = b["util"]
    used, total = _sim_num(t.get("memoryUsedBytes")), _sim_num(t.get("memoryPhysicalBytes"))
    if used is not None and total is not None and total > 0 and 0 <= used <= total:
        mem = used / total
        p_used, p_total = used, total
    else:
        mem = b["mem"]
        p_total = _sim_num(d.get("memoryTotal")) or 0.0
        p_used = mem * p_total
    temp = _sim_num(t.get("temperatureCelsius"))
    if temp is None or temp <= 0:
        temp = b["temp"]
    power = _sim_num(t.get("powerWatts"))
    if power is None or power < 0:
        power = b["power"]
    return {"util": util, "mem": mem, "memUsed": p_used, "memTotal": p_total, "temp": temp, "power": power}


def _apply_inventory_metrics(data, by_node):
    """概览 inventory：机器镜像的 summary 为 null、设备缺遥测字段。
    用 /api/v1/devices 的分配量 + /api/v1/device 的遥测，按上游口径补齐 summary 与逐卡利用率/显存占用率；
    模拟卡缺少 exporter 遥测时，按稳定基线合成（与趋势曲线同源，末端一致）。"""
    devices = data.get("devices") or []
    if not devices:
        return data
    raw_map = {}
    for node, ds in by_node.items():
        for d in ds:
            raw_map[(node, _norm_dev_id(d.get("uuid")))] = d
    tel = _device_telemetry_by_uuid([str(x.get("uuid") or "") for ds in by_node.values() for x in ds])

    comp_alloc = comp_cap = comp_cnt = 0.0
    mem_alloc = mem_cap = mem_cnt = 0.0
    util_sum = util_cnt = 0.0
    phys_used = phys_total = phys_cnt = 0.0

    for dv in devices:
        raw = raw_map.get((dv.get("node"), _norm_dev_id(dv.get("deviceId")))) or {}
        cu, ct = _sim_num(raw.get("coreUsed")), _sim_num(raw.get("coreTotal"))
        if raw.get("coreUsedKnown") and ct and ct > 0 and cu is not None and cu >= 0:
            comp_alloc += cu / ct
            comp_cap += 1.0
            comp_cnt += 1
        mu, mt = _sim_num(raw.get("memoryUsed")), _sim_num(raw.get("memoryTotal"))
        if mt and mt > 0 and mu is not None and mu >= 0:
            mem_alloc += mu * 1048576.0
            mem_cap += mt * 1048576.0
            mem_cnt += 1

        uuid_raw = str(raw.get("uuid") or "")
        t = tel.get(uuid_raw) or {}
        m = _device_metrics(raw or dv, t)
        util, mem_ratio, p_used, p_total = m["util"], m["mem"], m["memUsed"], m["memTotal"]
        dv["utilizationRatio"] = round(util, 4)
        dv["memoryUsageRatio"] = round(mem_ratio, 4)
        dv["temperatureCelsius"] = round(m["temp"], 1)
        dv["powerWatts"] = round(m["power"], 1)
        util_sum += util
        util_cnt += 1
        if p_total and p_total > 0:
            phys_used += p_used
            phys_total += p_total
            phys_cnt += 1

    computed = {}
    if comp_cnt:
        computed["computeAllocatedRatio"] = comp_alloc
        computed["computeCapacityRatio"] = comp_cap
    if mem_cnt:
        computed["memoryAllocatedBytes"] = mem_alloc
        computed["memoryCapacityBytes"] = mem_cap
    if util_cnt:
        computed["utilizationRatio"] = util_sum / util_cnt
    if phys_cnt:
        computed["memoryUsedBytes"] = phys_used
        computed["memoryPhysicalBytes"] = phys_total
    if not computed:
        return data
    summary = data.get("summary")
    if not isinstance(summary, dict):
        summary = {}
    for k, v in computed.items():
        summary.setdefault(k, v)
    data["summary"] = summary
    return data


def _enrich_devices_list(data):
    """设备清单补齐 utilizationRatio / memoryUsageRatio / telemetryDeviceId，供使用分布、排行与详情使用。"""
    lst = data.get("list") if isinstance(data, dict) else None
    if not lst:
        return data
    tel = _device_telemetry_by_uuid([str(d.get("uuid") or "") for d in lst])
    for d in lst:
        u = str(d.get("uuid") or "")
        m = _device_metrics(d, tel.get(u) or {})
        d["utilizationRatio"] = round(m["util"], 4)
        d["memoryUsageRatio"] = round(m["mem"], 4)
        d["temperatureCelsius"] = round(m["temp"], 1)
        d["powerWatts"] = round(m["power"], 1)
        if not d.get("telemetryDeviceId"):
            d["telemetryDeviceId"] = u
        if not d.get("mode"):
            d["mode"] = "hami-core"
    return data


def _enrich_device_detail(data):
    """单卡详情缺遥测时补齐利用率、显存、温度、功耗，保证详情页与概览口径一致。"""
    if not isinstance(data, dict) or data.get("code"):
        return data
    u = str(data.get("uuid") or "")
    t = _device_telemetry_by_uuid([u]).get(u) or {}
    b = _sim_baseline(u)
    m = _device_metrics(data, t)
    if data.get("utilizationRatio") is None:
        data["utilizationRatio"] = round(m["util"], 4)
    if data.get("memoryUsedBytes") is None:
        mt = _sim_num(data.get("memoryTotal")) or m["memTotal"] or 0.0
        data["memoryUsedBytes"] = round(m["mem"] * mt, 2) if mt else None
        data["memoryPhysicalBytes"] = mt or None
    if data.get("temperatureCelsius") is None:
        data["temperatureCelsius"] = round(m["temp"], 1)
    if data.get("powerWatts") is None:
        data["powerWatts"] = round(m["power"], 1)
    return data


def _iso_ts(v):
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _sim_scope_units(scope, q):
    devices = _sim_all_devices()
    if scope == "device":
        did = (q.get("device_id") or [""])[0]
        sel = [d for d in devices if str(d.get("uuid")) == did or _norm_dev_id(d.get("uuid")) == _norm_dev_id(did)]
        if not sel:
            sel = [{"uuid": did or "device"}]
    elif scope == "node":
        node = (q.get("node") or [""])[0]
        uid = (q.get("node_uid") or [""])[0]
        sel = [d for d in devices if (node and d.get("nodeName") == node) or (uid and d.get("nodeUid") == uid)]
        if not sel:
            sel = [{"uuid": node or uid or "node"}]
    elif scope == "container":
        key = "/".join((q.get(k) or [""])[0] for k in ("namespace", "pod", "container"))
        return [{"key": key or "container", "raw": {}, "tel": {}, "container": True}]
    else:
        sel = devices
        if not sel:
            sel = [{"uuid": "cluster"}]
    tel = _device_telemetry_by_uuid([str(d.get("uuid") or "") for d in sel])
    return [{"key": str(d.get("uuid") or ""), "raw": d, "tel": tel.get(str(d.get("uuid") or "")) or {}} for d in sel]


def _sim_trend_value(units, scope, metric, ts, now):
    if not units:
        return 0.0
    if units[0].get("container"):
        key = units[0]["key"]
        b = _sim_baseline(key)
        if metric in ("compute_utilization_percent", "memory_utilization_percent"):
            base = b["util"] if metric.startswith("compute") else b["mem"]
            amp, period = (0.08, 1800) if metric.startswith("compute") else (0.06, 2400)
            return 100.0 * max(0.0, min(0.99, _sim_wave(base, ts, now, key + metric, amp, period)))
        if metric in ("compute_allocation_percent", "memory_allocation_percent"):
            base = b["util"] * 0.6 if metric.startswith("compute") else b["mem"] * 0.6
            return 100.0 * max(0.0, min(0.99, _sim_wave(base, ts, now, key + metric, 0.02, 3600)))
        if metric == "temperature_celsius":
            return _sim_wave(b["temp"], ts, now, key + metric, 2.0, 1200)
        if metric == "power_watts":
            return _sim_wave(b["power"], ts, now, key + metric, 8.0, 900)
        return 0.0
    vals = [_sim_device_values(u["key"], ts, now, u["tel"]) for u in units]
    n = len(vals)
    if metric == "compute_utilization_percent":
        return 100.0 * sum(v["util"] for v in vals) / n
    if metric == "memory_utilization_percent":
        return 100.0 * sum(v["mem"] for v in vals) / n
    if metric == "compute_allocation_percent":
        used = sum((_sim_num(u["raw"].get("coreUsed")) or 0.0) for u in units)
        tot = sum((_sim_num(u["raw"].get("coreTotal")) or 0.0) for u in units)
        return 100.0 * used / tot if tot > 0 else 0.0
    if metric == "memory_allocation_percent":
        used = sum((_sim_num(u["raw"].get("memoryUsed")) or 0.0) for u in units)
        tot = sum((_sim_num(u["raw"].get("memoryTotal")) or 0.0) for u in units)
        return 100.0 * used / tot if tot > 0 else 0.0
    if metric == "temperature_celsius":
        return sum(v["temp"] for v in vals) / n
    if metric == "power_watts":
        return sum(v["power"] for v in vals) / n
    return 0.0


def _fill_trends(data, query):
    """WebUI 趋势接口在模拟环境无 Prometheus 历史序列（no_data）时，用同一遥测基线合成曲线。
    已有真实点值的序列保持原样。"""
    series = data.get("series") if isinstance(data, dict) else None
    if not series:
        return data
    q = parse_qs(query or "")
    scope = (q.get("scope") or ["cluster"])[0]
    now = time.time()
    units = None
    for s in series:
        pts = s.get("points") or []
        if not pts or any(p.get("value") is not None for p in pts):
            continue
        if units is None:
            units = _sim_scope_units(scope, q)
        metric = s.get("metric")
        for p in pts:
            ts = _iso_ts(p.get("at"))
            if ts is None:
                continue
            p["value"] = round(_sim_trend_value(units, scope, metric, ts, now), 2)
        s["state"] = {"state": "ok", "reason": "", "params": {}, "source": "simulated",
                      "scope": scope, "observedAt": pts[-1].get("at")}
    return data


def _enrich_inventory_devices(data, by_node):
    """库存 devices 缺节点设备（如 MLU）时，按 /api/v1/devices 补齐并回填节点型号与卡数。"""
    nodes = data.get("nodes") or []
    devs = data.setdefault("devices", [])
    covered = {d.get("node") for d in devs}
    for n in nodes:
        name = n.get("name") or ""
        ds = by_node.get(name)
        if not ds:
            continue
        if not n.get("models"):
            n["models"] = sorted({d.get("type") for d in ds if d.get("type")})
        if not n.get("physicalDevices"):
            n["physicalDevices"] = len(ds)
        if name in covered:
            continue
        for d in ds:
            devs.append({
                "node": name, "provider": d.get("vendor"), "deviceId": d.get("uuid"),
                "model": d.get("type"), "healthy": d.get("health"),
            })
        covered.add(name)
    return data


@app.get("/cp/monitor/hami/{path:path}")
def monitor_hami_proxy(path: str, request: Request, user=Depends(current_user)):
    url = f"{WEBUI_URL}/api/v1/{path}"
    if request.url.query:
        url += "?" + request.url.query
    try:
        r = httpx.get(url, timeout=8.0)
    except Exception as e:
        return JSONResponse(status_code=502, content={"detail": f"HAMi-WebUI 不可达: {e}"})
    try:
        data = r.json()
    except Exception:
        return Response(content=r.text, status_code=r.status_code, media_type="application/json")
    norm = path.rstrip("/")
    if r.status_code == 200:
        try:
            if norm in ("overview/inventory", "nodes"):
                by_node = _monitor_devices_by_node()
                if by_node:
                    if norm == "nodes":
                        _enrich_node_devices(data, by_node)
                    else:
                        _enrich_inventory_devices(data, by_node)
                        _apply_inventory_metrics(data, by_node)
            elif norm.startswith("nodes/") and "/" not in norm[len("nodes/"):]:
                by_node = _monitor_devices_by_node()
                if by_node:
                    _enrich_node_detail(data, by_node)
            elif norm == "devices":
                _enrich_devices_list(data)
            elif norm == "device":
                _enrich_device_detail(data)
            elif norm == "telemetry/trends":
                _fill_trends(data, request.url.query)
        except Exception:
            pass
    return JSONResponse(status_code=r.status_code, content=data)


# ---------------------------------------------------------------------------
# 控制台前端静态资源
# ---------------------------------------------------------------------------
@app.get("/logo.png")
def brand_logo():
    return FileResponse(os.path.join(WEB_DIR, "logo.png"), media_type="image/png", headers={"Cache-Control": "no-store"})


@app.get("/monitor.js")
def monitor_js():
    return FileResponse(os.path.join(WEB_DIR, "monitor.js"), media_type="application/javascript", headers={"Cache-Control": "no-store"})


@app.get("/monitor.css")
def monitor_css():
    return FileResponse(os.path.join(WEB_DIR, "monitor.css"), media_type="text/css", headers={"Cache-Control": "no-store"})
@app.get("/")
def index():
    return FileResponse(os.path.join(WEB_DIR, "index.html"), headers={"Cache-Control": "no-store"})


@app.get("/app.js")
def app_js():
    return FileResponse(os.path.join(WEB_DIR, "app.js"), media_type="application/javascript", headers={"Cache-Control": "no-store"})


@app.get("/styles.css")
def styles_css():
    return FileResponse(os.path.join(WEB_DIR, "styles.css"), media_type="text/css", headers={"Cache-Control": "no-store"})


if os.path.isdir(os.path.join(WEB_DIR, "assets")):
    app.mount("/assets", StaticFiles(directory=os.path.join(WEB_DIR, "assets")), name="assets")

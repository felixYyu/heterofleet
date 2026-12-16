"""端到端冒烟测试：覆盖任务/排队/配额回收、超卖审批、API 接入凭证、网关调用、硬件隔离回池。
用法：python smoke_test.py  （需 platform 已 docker compose up，且为初始种子数据）
"""
import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8080"
ADMIN = {"X-Role": "admin", "X-User": "admin"}
USER = {"X-Role": "user", "X-User": "zhangwei"}
PASS, FAIL = [], []


def call(method, path, body=None, headers=None):
    h = {"Content-Type": "application/json"}
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read().decode()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("  PASS  " if cond else "  FAIL  ") + name + (f"  -> {detail}" if detail and not cond else ""))


def main():
    print("1) 配额视图与种子数据")
    st, qv = call("GET", "/cp/quotas", headers=ADMIN)
    rows = {r["gpu_type"]: r for r in qv["rows"]}
    check("物理配额总量 8/8/1", st == 200 and rows["A100"]["total"] == 8 and rows["K100_AI"]["total"] == 8 and rows["Ascend910B"]["total"] == 1, rows)
    check("授信上限 = 8×0.88×1.3=9.15", abs(rows["A100"]["credit_capacity"] - 9.15) < 0.01, rows["A100"])

    print("2) 任务提交 → 自动锁定 → 运行 → 1 卡分摊")
    st, apps = call("GET", "/cp/apps", headers=USER)
    app_agent = next(a for a in apps if a["name"] == "工单智能助手")
    st, t = call("POST", "/cp/tasks", {"app_id": app_agent["id"], "task_type": "agent", "prompt": "帮我查一下工装状态", "logical_model": "general-chat", "duration_sec": 5}, USER)
    check("提交任务成功且已锁定/运行", st == 200 and t["state"] in ("QUOTA_LOCKED", "ACTIVE", "PENDING"), (st, t))
    tid = t["id"]
    seen = set()
    for _ in range(12):
        _, td = call("GET", f"/cp/tasks/{tid}", headers=USER)
        seen.add(td["state"])
        if td["state"] == "RELEASED":
            break
        time.sleep(1)
    check("任务走完 QUOTA_LOCKED→ACTIVE→RELEASED", "RELEASED" in seen and ("ACTIVE" in seen or "QUOTA_LOCKED" in seen), seen)
    _, qv2 = call("GET", "/cp/quotas", headers=ADMIN)
    r = next(x for x in qv2["rows"] if x["gpu_type"] == "A100")
    check("任务结束后物理占用归零", r["used"] == 0 and r["locked"] == 0, r)
    _, usage = call("GET", "/cp/usage", headers=USER)
    check("用量结算产生 token 记录", any(u["task_id"] == tid and u["total_tokens"] > 0 for u in usage), usage[:1])

    print("3) 应用内 FIFO 排队（工单智能助手 A100 上限 2）")
    ids = []
    for i in range(3):
        st, tt = call("POST", "/cp/tasks", {"app_id": app_agent["id"], "task_type": "inference", "prompt": f"并发测试 {i}", "logical_model": "general-chat", "duration_sec": 4}, USER)
        ids.append(tt["id"])
    _, t3 = call("GET", f"/cp/tasks/{ids[2]}", headers=USER)
    check("第 3 个任务进入应用内队列等待", t3["state"] == "PENDING" and t3["queue"] and t3["queue"]["queue_scope"] == "app", t3)
    _, q = call("GET", "/cp/queues", headers=ADMIN)
    check("队列管理可见等待任务", any(x["task_id"] == ids[2] for x in q), q)
    released = False
    for _ in range(20):
        _, t3 = call("GET", f"/cp/tasks/{ids[2]}", headers=USER)
        if t3["state"] == "RELEASED":
            released = True
            break
        time.sleep(1.5)
    check("前序任务释放后队首自动调度并完成", released, t3["state"])

    print("4) 授信层超卖审批与配置")
    _, pend = call("GET", "/cp/approval/requests?state=pending", headers=ADMIN)
    req = next(r for r in pend if r["app_name"] == "工单智能助手")
    st, res = call("POST", f"/cp/approval/requests/{req['id']}/approve", {"comment": "同意"}, ADMIN)
    check("审批通过：2→3 卡后合计 9 ≤ 9.15", st == 200, (st, res))
    _, app_kb = call("GET", "/cp/apps", headers=ADMIN)
    kb = next(a for a in app_kb if a["name"] == "质量知识库")
    st, bad_req = call("POST", f"/cp/apps/{kb['id']}/quota-requests", {"gpu_type": "A100", "limit_total": 5, "reserved": 0, "peak_basis": 4, "valid_months": 6, "purpose": "超额测试"}, ADMIN) if False else (0, None)
    # 用质量知识库负责人 lina 提交
    st, bad_req = call("POST", f"/cp/apps/{kb['id']}/quota-requests", {"gpu_type": "A100", "limit_total": 5, "peak_basis": 4, "valid_months": 6, "purpose": "超额测试"}, {"X-Role": "user", "X-User": "lina"})
    check("提交超额申请成功", st == 200, (st, bad_req))
    st, res = call("POST", f"/cp/approval/requests/{bad_req['id']}/approve", {"comment": "测试"}, ADMIN)
    check("审批被授信上限拦截（409 OVERSELL_EXCEEDED）", st == 409 and res.get("detail", {}).get("code") == "OVERSELL_EXCEEDED", (st, res))
    call("POST", f"/cp/approval/requests/{bad_req['id']}/reject", {"comment": "超过授信上限，驳回"}, ADMIN)
    st, cfg = call("PUT", "/cp/config/oversell-ratio", {"oversell_ratio": 1.5, "reserved_percent": 10}, ADMIN)
    check("管理员修改超卖系数", st == 200 and cfg["oversell_ratio"] == 1.5, (st, cfg))
    st, bad = call("PUT", "/cp/config/oversell-ratio", {"oversell_ratio": 9}, ADMIN)
    check("普通用户不可改超卖配置 / 越界被拒", st in (400, 403, 422), st)
    st, _ = call("PUT", "/cp/config/oversell-ratio", {"oversell_ratio": 1.3, "reserved_percent": 12}, USER)
    check("普通用户调用配置接口返回 403", st == 403, st)
    call("PUT", "/cp/config/oversell-ratio", {"oversell_ratio": 1.3, "reserved_percent": 12}, ADMIN)

    print("5) 业务系统 API 接入：审批 → 凭证 → OAuth → 网关")
    _, aps = call("GET", "/cp/app-applications?state=pending", headers=ADMIN)
    ar = next(x for x in aps if x["app_name"] == "MES 报表助手")
    st, cred = call("POST", f"/cp/app-applications/{ar['id']}/approve", {"scopes": "general-chat", "ip_whitelist": "", "comment": "同意接入"}, ADMIN)
    check("接入申请通过并颁发 AppKey/AppSecret", st == 200 and cred["app_key"].startswith("ak_") and cred["app_secret"].startswith("sk_"), (st, cred))
    key, sec, new_app_id = cred["app_key"], cred["app_secret"], cred["app"]["id"]
    st, tok = call("POST", "/v1/oauth/token", {"grant_type": "client_credentials", "client_id": key, "client_secret": sec}, {})
    check("AppKey+AppSecret 换取 access_token", st == 200 and tok.get("access_token"), (st, tok))
    token = tok["access_token"]
    auth = {"Authorization": "Bearer " + token}
    st, models = call("GET", "/v1/models", headers=auth)
    check("/v1/models 仅返回授权逻辑模型 general-chat", st == 200 and [m["id"] for m in models["data"]] == ["general-chat"], (st, models))
    st, chat = call("POST", "/v1/chat/completions", {"model": "general-chat", "messages": [{"role": "user", "content": "生成班组日报"}]}, auth)
    check("/v1/chat/completions 调用成功并命中后端", st == 200 and chat["choices"][0]["message"]["content"], (st, chat))
    st, chat_deny = call("POST", "/v1/chat/completions", {"model": "secret-chat", "messages": [{"role": "user", "content": "x"}]}, auth)
    check("未授权逻辑模型被拒（403 SCOPE_DENIED）", st == 403, (st, chat_deny))
    st, _ = call("POST", "/v1/chat/completions", {"model": "general-chat", "messages": [{"role": "user", "content": "x"}]}, {"Authorization": "Bearer bad"})
    check("无效 token 被拒", st == 401, st)
    _, usage_admin = call("GET", "/cp/usage?limit=20", headers=ADMIN)
    check("网关调用用量记入该应用（task_id 为空）", any(u["app_id"] == new_app_id and u["task_id"] is None and u["total_tokens"] > 0 for u in usage_admin))
    # 重置密钥
    st, rst = call("POST", f"/cp/apps/{new_app_id}/credentials/reset", headers=ADMIN)
    check("重置 AppSecret", st == 200 and rst["app_secret"] != sec, (st, rst))
    st, _ = call("POST", "/v1/oauth/token", {"client_id": key, "client_secret": sec}, {})
    check("旧 AppSecret 立即失效", st == 401, st)
    st, tok2 = call("POST", "/v1/oauth/token", {"client_id": key, "client_secret": rst["app_secret"]}, {})
    check("新 AppSecret 可用", st == 200, (st, tok2))
    # IP 白名单
    call("PUT", f"/cp/apps/{new_app_id}", {"ip_whitelist": "10.99.0.0/16"}, ADMIN)
    st, ipres = call("POST", "/v1/oauth/token", {"client_id": key, "client_secret": rst["app_secret"]}, {})
    check("IP 不在白名单被拒（403）", st == 403, (st, ipres))
    call("PUT", f"/cp/apps/{new_app_id}", {"ip_whitelist": ""}, ADMIN)
    # 停用
    st, _ = call("POST", f"/cp/apps/{new_app_id}/disable", headers=ADMIN)
    st2, _ = call("POST", "/v1/oauth/token", {"client_id": key, "client_secret": rst["app_secret"]}, {})
    check("停用应用后凭证立即失效", st == 200 and st2 == 401, (st, st2))

    print("6) 硬件隔离与回池")
    _, devs = call("GET", "/cp/resources/devices", headers=ADMIN)
    dev = next(d for d in devs if d["gpu_type"] == "A100" and d["state"] == "healthy")
    st, res = call("POST", f"/cp/resources/devices/{dev['id']}/isolate", {"fault_code": "smoke test"}, ADMIN)
    _, qv3 = call("GET", "/cp/quotas", headers=ADMIN)
    a100 = next(x for x in qv3["rows"] if x["gpu_type"] == "A100")
    check("隔离 1 卡后 A100 总量 8→7", st == 200 and a100["total"] == 7 and a100["available"] == 7, (st, a100))
    st, _ = call("POST", f"/cp/resources/devices/{dev['id']}/restore", headers=ADMIN)
    _, qv4 = call("GET", "/cp/quotas", headers=ADMIN)
    a100 = next(x for x in qv4["rows"] if x["gpu_type"] == "A100")
    check("回池后 A100 总量恢复 8", st == 200 and a100["total"] == 8, (st, a100))
    st, res = call("POST", "/cp/resources/reconcile", headers=ADMIN)
    check("与 HAMi-WebUI 对账可执行且无漂移", st == 200 and res.get("ok") is True and len(res.get("changes", [])) == 0, (st, res))

    print("7) 模型部署与路由")
    st, m = call("POST", "/cp/models", {"name": "Qwen2.5-14B-Test", "version": "v1.0", "logical_model": "general-chat", "runtime": "vLLM", "sec_level": "内部"}, ADMIN)
    check("注册模型", st == 200 and m["status"] == "registered", (st, m))
    st, _ = call("POST", f"/cp/models/{m['id']}/deploy", {"logical_model": "general-chat", "runtime": "vLLM", "sec_level": "内部"}, ADMIN)
    running = None
    for _ in range(8):
        _, ms = call("GET", "/cp/models", headers=ADMIN)
        running = next((x for x in ms if x["id"] == m["id"]), None)
        if running and running["status"] == "running":
            break
        time.sleep(1.2)
    check("部署完成自动注册 backend 并接入路由", running and running["status"] == "running" and running["backend_id"], running)
    _, routes = call("GET", "/cp/routes", headers=ADMIN)
    rule = next(r for r in routes["rules"] if r["logical_model"] == "general-chat")
    check("路由候选追加新后端", any(c["backend_id"] == running["backend_id"] for c in rule["candidates"]), rule["candidates"])
    st, _ = call("POST", f"/cp/models/{m['id']}/stop", headers=ADMIN)
    _, _, = call("GET", "/cp/routes", headers=ADMIN)
    _, routes2 = call("GET", "/cp/routes", headers=ADMIN)
    be = next(b for b in routes2["backends"] if b["backend_id"] == running["backend_id"])
    check("停止模型后 backend 下线", st == 200 and be["health"] == "offline", (st, be))

    print("\n========== 结果：%d PASS / %d FAIL ==========" % (len(PASS), len(FAIL)))
    if FAIL:
        print("失败项：", FAIL)
        sys.exit(1)


if __name__ == "__main__":
    main()

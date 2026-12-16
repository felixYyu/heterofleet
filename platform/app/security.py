"""凭证、令牌与密级工具。"""
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import time

TOKEN_SECRET = os.environ.get("TOKEN_SECRET", "heterofleet-local-dev-secret-change-me")
CLEARANCE = {"内部": 1, "秘密": 2}
CLEARANCE_LABEL = {1: "内部", 2: "秘密"}


def new_app_key() -> str:
    return "ak_" + secrets.token_hex(8)


def new_app_secret() -> str:
    return "sk_" + secrets.token_hex(16)


def hash_secret(secret: str) -> str:
    return hashlib.sha256((TOKEN_SECRET + ":" + secret).encode()).hexdigest()


def verify_secret(secret: str, digest: str) -> bool:
    return hmac.compare_digest(hash_secret(secret), digest)


def clearance_of(level: str) -> int:
    return CLEARANCE.get(level, 1)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def mint_token(app_id: int, app_key: str, ttl: int = 3600) -> str:
    payload = {"aid": app_id, "ak": app_key, "exp": int(time.time()) + ttl}
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    sig = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
    return body + "." + sig


def read_token(token: str):
    try:
        body, sig = token.split(".", 1)
        expect = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expect):
            return None
        payload = json.loads(_unb64(body))
        if payload.get("exp", 0) < time.time():
            return None
        return payload
    except Exception:
        return None


def is_private_or_loopback(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_loopback or ip.is_private
    except ValueError:
        return host in ("localhost", "host.docker.internal", "testclient")


def ip_allowed(client_host: str, whitelist: str) -> bool:
    """白名单为空表示仅平台内网/回环可调用；非空则按 CIDR 匹配。"""
    items = [x.strip() for x in (whitelist or "").split(",") if x.strip()]
    if not items:
        return is_private_or_loopback(client_host)
    try:
        ip = ipaddress.ip_address(client_host)
    except ValueError:
        return False
    for cidr in items:
        try:
            if "/" in cidr:
                if ip in ipaddress.ip_network(cidr, strict=False):
                    return True
            elif ip == ipaddress.ip_address(cidr):
                return True
        except ValueError:
            continue
    return False

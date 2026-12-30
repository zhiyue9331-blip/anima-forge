#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Anima Forge — 本地 Google Colab 控制面与 HTTP-over-WS / RuntimeProxy 零公网桥接器
通过 `uv run --with google-colab-cli python colab_bridge.py <subcommand>` 按需运行。
所有凭据由 google-colab-cli 官方 Keyring / OAuth PKCE 托管，绝不向模型上下文泄露 Token。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import base64
from importlib import resources
import json
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from typing import Any, Dict, Optional

import requests
from google.auth.exceptions import RefreshError
from google.auth.transport.requests import AuthorizedSession, Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from colab_cli.auth import (
    LEGACY_TOKEN_PATH,
    PUBLIC_SCOPES,
    _get_token_from_keyring,
    _save_token_to_keyring,
    get_credentials,
)
from colab_cli.client import (
    Accelerator,
    Client,
    ColabRequestError,
    HIGH_MEM_ONLY_ACCELERATORS,
    Prod,
    TooManyAssignmentsError,
    Variant,
    resolve_assign_shape,
)
from colab_cli.common import state as colab_state
from colab_cli.contents import ContentsClient
from colab_cli.runtime import ColabRuntime
from colab_cli.state import SessionState
from colab_cli.utils import get_status_code, open_url_in_browser

SESSION_ALIAS = "anima_forge"

GPU_MAP = {
    "T4": Accelerator.T4,
    "L4": Accelerator.L4,
    "A100": Accelerator.A100,
    "H100": Accelerator.H100,
    "G4": Accelerator.G4,
}


def emit_json(payload: Dict[str, Any], exit_code: int = 0) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    if exit_code != 0:
        sys.exit(exit_code)


def _load_oauth_client_config() -> Dict[str, Any]:
    """加载 google-colab-cli 内置或用户自定义的 OAuth 客户端配置。"""
    custom_path = colab_state.client_oauth_config
    if custom_path and os.path.exists(custom_path):
        with open(custom_path, "r", encoding="utf-8") as f:
            return json.load(f)
    cfg_res = resources.files("colab_cli").joinpath("oauth_config.json")
    return json.loads(cfg_res.read_text(encoding="utf-8"))


def _load_non_interactive_credentials() -> Optional[Credentials]:
    """
    非阻塞读取已保存的 OAuth 凭据（绝不调用 input() 阻塞子进程）。
    若凭据过期且有 refresh_token，自动静默刷新并写回系统加密 Keyring。
    """
    creds: Optional[Credentials] = None
    try:
        token_json = _get_token_from_keyring()
        if token_json:
            creds = Credentials.from_authorized_user_info(json.loads(token_json))
    except Exception:
        if not os.path.exists(LEGACY_TOKEN_PATH):
            raise RuntimeError("暂时无法读取系统凭据库，请重试") from None

    if not creds and os.path.exists(LEGACY_TOKEN_PATH):
        try:
            creds = Credentials.from_authorized_user_file(LEGACY_TOKEN_PATH)
        except Exception:
            raise RuntimeError("无法读取本地授权记录，请检查凭据存储") from None

    if not creds:
        return None

    # Refresh before the next 5-minute heartbeat, including after system sleep.
    expiry = creds.expiry
    renew = expiry is not None and expiry.replace(tzinfo=timezone.utc) <= datetime.now(timezone.utc) + timedelta(minutes=10)
    if renew or not creds.valid:
        if (renew or creds.expired) and creds.refresh_token:
            try:
                creds.refresh(Request())
                _save_token_to_keyring(creds.to_json())
            except Exception as exc:
                if isinstance(exc, RefreshError) and "invalid_grant" in str(exc):
                    return None
                raise RuntimeError("Google 凭证刷新或保存失败，请稍后重试") from None
        elif not creds.valid:
            return None

    return creds


def _get_non_interactive_client() -> Optional[Client]:
    """仅在已登录时构造 Colab Client，未登录时立即返回 None。"""
    creds = _load_non_interactive_credentials()
    if not creds:
        return None
    authed_session = AuthorizedSession(creds)
    use_public = colab_state.settings_store.load().use_public_api
    return Client(
        Prod(),
        authed_session,
        use_public_api=use_public,
        settings_store=colab_state.settings_store,
    )


def _extract_proxy_info(obj: Any) -> tuple[str, str, Optional[str]]:
    """兼容 PostAssignmentResponse、Assignment 与 ListedAssignment 的代理令牌提取。"""
    proxy = getattr(obj, "runtime_proxy_info", None)
    if proxy is not None:
        url = getattr(proxy, "url", "") or ""
        token = getattr(proxy, "token", "") or ""
        exp_fn = getattr(proxy, "expires_at", None)
        exp = exp_fn() if callable(exp_fn) else None
        return url, token, str(exp) if exp else None
    return (
        getattr(obj, "url", "") or "",
        getattr(obj, "runtime_proxy_token", "") or getattr(obj, "token", "") or "",
        None,
    )


def cmd_session(_args: argparse.Namespace) -> None:
    """Check only the keyring and OAuth refresh, independent of Colab API availability."""
    try:
        creds = _load_non_interactive_credentials()
    except Exception:
        emit_json({"ok": False, "reason": "credential_check_failed"})
        return
    emit_json({"ok": True, "logged_in": bool(creds and creds.valid)})


def cmd_status(_args: argparse.Namespace) -> None:
    """非阻塞检查 OAuth 登录状态、算力额度 (CCU) 及当前活跃的 Colab 运行时列表。"""
    try:
        client = _get_non_interactive_client()
    except Exception:
        emit_json({"ok": False, "reason": "credential_check_failed"})
        return
    if client is None:
        emit_json({"ok": True, "logged_in": False, "assignments": []})
        return

    try:
        api_ok, tun_ok = client.check_api_access()
    except Exception:
        api_ok = tun_ok = False

    if not (api_ok or tun_ok):
        # OAuth 凭证已加载。实例查询失败不能证明用户退出了登录。
        emit_json({"ok": True, "logged_in": True, "api_unavailable": True})
        return

    ccu_data: Dict[str, Any] = {}
    try:
        info = client.get_consumption_user_info()
        ccu_data = {
            "tier": getattr(info, "subscription_tier", None) or str(getattr(info, "tier", "unknown")),
            "paid_balance": getattr(info, "paid_compute_units_balance", None),
            "free_quota": getattr(info, "free_tokens", None),
        }
    except Exception:
        pass

    assignments_out = []
    try:
        for item in client.list_assignments():
            url, _, _ = _extract_proxy_info(item)
            assignments_out.append(
                {
                    "endpoint": getattr(item, "endpoint", ""),
                    "accelerator": str(getattr(item, "accelerator", "NONE")),
                    "variant": str(getattr(item, "variant", "DEFAULT")),
                    "machine_shape": str(getattr(item, "machine_shape", "")),
                    "has_proxy_url": bool(url),
                }
            )
    except Exception as exc:
        ccu_data["list_warning"] = str(exc)

    emit_json(
        {
            "ok": True,
            "logged_in": True,
            "ccu": ccu_data,
            "assignments": assignments_out,
        }
    )


def cmd_login(_args: argparse.Namespace) -> None:
    """
    启动本地 localhost 随机端口 PKCE OAuth2 回环授权流程：
    1. 立即向 stdout 输出第 1 行 `{"event": "auth_url", "auth_url": "..."}` 供宿主立即唤起前台浏览器；
    2. 本地 HTTP 回调服务器等待 Google OAuth 重定向带回 `?code=...`（最长 240 秒）；
    3. 自动换取 Token 写入 google-colab-cli 加密 Keyring，并输出第 2 行完成事件。
    """
    try:
        # 允许 http://localhost 回环回调交换授权码（RFC 8252 Desktop App 规范）
        os.environ["OAUTHLIB_INSECURE_TRANSPORT"] = "1"
        os.environ["OAUTHLIB_RELAX_TOKEN_SCOPE"] = "1"

        client_config = _load_oauth_client_config()
        callback_holder: Dict[str, Optional[str]] = {"path": None, "error": None}

        class OAuthCallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(parsed.query)
                if "code" in qs:
                    callback_holder["path"] = self.path
                    html = (
                        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                        "<title>Anima Forge 授权成功</title>"
                        "<style>body{background:#0f1117;color:#eef1f8;font-family:system-ui,sans-serif;"
                        "display:flex;align-items:center;justify-content:center;height:100vh;margin:0}"
                        ".box{background:#171a24;border:1px solid rgba(148,163,184,0.25);padding:32px 40px;"
                        "border-radius:14px;text-align:center;max-width:460px}</style></head>"
                        "<body><div class='box'><h2>✅ Google Colab 授权成功！</h2>"
                        "<p style='color:#9aa3b8'>凭据已安全存入本机加密密钥环。你可以关闭此页面并返回 Antigravity Anima Forge 工作台。</p>"
                        "</div></body></html>"
                    ).encode("utf-8")
                    self.send_response(200)
                elif "error" in qs:
                    callback_holder["error"] = qs["error"][0]
                    html = (
                        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'></head>"
                        f"<body><h3>❌ 授权被取消或失败: {qs['error'][0]}</h3></body></html>"
                    ).encode("utf-8")
                    self.send_response(400)
                else:
                    # 忽略 /favicon.ico 等杂项请求
                    self.send_response(204)
                    self.end_headers()
                    return

                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)

        httpd = HTTPServer(("localhost", 0), OAuthCallbackHandler)
        httpd.timeout = 1.0
        port = httpd.server_address[1]
        redirect_uri = f"http://localhost:{port}/"

        flow = InstalledAppFlow.from_client_config(
            client_config,
            PUBLIC_SCOPES,
            autogenerate_code_verifier=True,
        )
        flow.redirect_uri = redirect_uri
        auth_url, _ = flow.authorization_url(prompt="consent", access_type="offline")

        # 第一时间把授权 URL 吐给 Node.js 控制面，由宿主立即打开浏览器并返回前端
        emit_json(
            {
                "event": "auth_url",
                "ok": True,
                "auth_url": auth_url,
                "redirect_uri": redirect_uri,
                "port": port,
            }
        )

        deadline = time.time() + 240.0
        while time.time() < deadline and callback_holder["path"] is None and callback_holder["error"] is None:
            httpd.handle_request()
        httpd.server_close()

        if callback_holder["error"]:
            emit_json({"event": "completed", "ok": False, "error": f"Google 授权未通过: {callback_holder['error']}"}, exit_code=1)
            return

        if not callback_holder["path"]:
            emit_json({"event": "completed", "ok": False, "error": "等待浏览器 OAuth 回调超时 (240s)"}, exit_code=1)
            return

        full_resp_url = f"http://localhost:{port}{callback_holder['path']}"
        flow.oauth2session.scope = None
        token = flow.fetch_token(authorization_response=full_resp_url)
        flow.oauth2session.scope = token.get("scope")

        _save_token_to_keyring(flow.credentials.to_json())
        emit_json({"event": "completed", "ok": True, "logged_in": True, "message": "Google Colab OAuth 授权成功"})
    except Exception as exc:
        emit_json({"event": "completed", "ok": False, "error": f"OAuth 登录失败: {exc}"}, exit_code=1)


def _require_client() -> Client:
    client = _get_non_interactive_client()
    if client is None:
        raise RuntimeError("尚未登录 Google Colab，请先点击「Google OAuth 登录」完成浏览器授权。")
    return client


def _save_session(endpoint: str, url: str, token: str, accelerator: str, variant: str = "VARIANT_GPU") -> SessionState:
    sess = SessionState(
        name=SESSION_ALIAS,
        token=token,
        url=url,
        endpoint=endpoint,
        accelerator=accelerator,
        variant=variant,
    )
    colab_state.store.add(sess)
    return sess


def _refresh_endpoint_session(endpoint: Optional[str] = None) -> SessionState:
    """通过服务端活跃分配刷新或接管指定 endpoint 的最新 RuntimeProxy URL 与 Token。"""
    client = _require_client()
    listed = client.list_assignments()
    target = None
    if endpoint:
        target = next((a for a in listed if getattr(a, "endpoint", "") == endpoint), None)
    if target is None and listed:
        gpu_items = [a for a in listed if str(getattr(a, "accelerator", "NONE")).upper() not in ("NONE", "")]
        target = gpu_items[0] if gpu_items else listed[0]

    if target is None:
        raise RuntimeError("当前账号下没有活跃的 Colab 运行时，请先点击一键开卡或在 Colab 网页端连接 GPU 后点击接管。")

    ep = getattr(target, "endpoint", "")
    url, token, _ = _extract_proxy_info(target)

    if not url or not token:
        try:
            existing = colab_state.store.get(SESSION_ALIAS)
            if existing and existing.endpoint == ep and existing.url and existing.token:
                url, token = existing.url, existing.token
        except Exception:
            pass

    if not url or not token:
        get_fn = getattr(client, "get_assignment", None)
        if callable(get_fn):
            refreshed = get_fn(ep)
            url, token, _ = _extract_proxy_info(refreshed)

    accel = str(getattr(target, "accelerator", "T4"))
    variant = str(getattr(target, "variant", "GPU"))
    return _save_session(ep, url, token, accel, variant)


def cmd_assign(args: argparse.Namespace) -> None:
    """无头申请 T4 / L4 / A100 GPU；若返回 503 自动给出网页开卡一键接管指引。"""
    try:
        client = _require_client()
    except Exception as exc:
        emit_json({"ok": False, "status": "not_logged_in", "error": str(exc)}, exit_code=1)
        return

    gpu_key = (args.gpu or "T4").upper()
    accelerator = GPU_MAP.get(gpu_key, Accelerator.T4)
    high_mem = bool(args.high_mem) and accelerator not in HIGH_MEM_ONLY_ACCELERATORS
    shape = resolve_assign_shape(accelerator, high_mem=high_mem)

    try:
        res = client.assign(
            uuid.uuid4(),
            variant=Variant.GPU,
            accelerator=accelerator,
            shape=shape,
        )
        url, token, _ = _extract_proxy_info(res)
        endpoint = getattr(res, "endpoint", "")
        _save_session(endpoint, url, token, gpu_key, "GPU")
        emit_json(
            {
                "ok": True,
                "status": "assigned",
                "endpoint": endpoint,
                "accelerator": gpu_key,
                "has_proxy": bool(url and token),
            }
        )
    except TooManyAssignmentsError:
        emit_json(
            {
                "ok": False,
                "status": "too_many_sessions",
                "need_web_takeover": True,
                "colab_url": "https://colab.research.google.com/",
                "error": "活跃 Colab 会话数量已达上限，可直接点击「一键接管已有实例」或先释放旧会话。",
            }
        )
    except ColabRequestError as exc:
        code = get_status_code(exc)
        if code in (502, 503, 504, 429):
            emit_json(
                {
                    "ok": False,
                    "status": "need_web_takeover",
                    "http_status": code,
                    "need_web_takeover": True,
                    "colab_url": "https://colab.research.google.com/",
                    "error": f"Google 无头开卡接口返回 HTTP {code}（人机风控或算力紧张）。请在浏览器打开 Colab 网页连接 {gpu_key} GPU，随后回到面板点击「一键接管网页实例」。",
                }
            )
        else:
            emit_json({"ok": False, "status": "assign_error", "http_status": code, "error": str(exc)}, exit_code=1)
    except Exception as exc:
        emit_json({"ok": False, "status": "assign_error", "error": str(exc)}, exit_code=1)


def cmd_adopt(args: argparse.Namespace) -> None:
    """一键接管用户在网页端打开的 Colab GPU 实例。"""
    try:
        sess = _refresh_endpoint_session(args.endpoint)
        emit_json(
            {
                "ok": True,
                "status": "adopted",
                "endpoint": sess.endpoint,
                "accelerator": sess.accelerator,
                "has_proxy": bool(sess.url and sess.token),
            }
        )
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)}, exit_code=1)


def cmd_unassign(args: argparse.Namespace) -> None:
    """释放 Colab GPU 运行时，立即停止算力消耗。"""
    try:
        client = _require_client()
        ep = args.endpoint
        if not ep:
            sess = colab_state.store.get(SESSION_ALIAS)
            ep = sess.endpoint if sess else ""
        if not ep:
            listed = client.list_assignments()
            if listed:
                ep = getattr(listed[0], "endpoint", "")
        if ep:
            client.unassign(ep)
        emit_json({"ok": True, "unassigned": ep})
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)}, exit_code=1)


def _open_browser_foreground(url: str) -> None:
    """在操作系统前台打开默认浏览器（避免 Windows windowsHide 子进程吞掉窗口）。"""
    try:
        if sys.platform == "win32":
            subprocess.Popen(
                ["rundll32.exe", "url.dll,FileProtocolHandler", url],
                 close_fds=True,
            )
        else:
            open_url_in_browser(url)
    except Exception:
        open_url_in_browser(url)


def cmd_mount_drive(args: argparse.Namespace) -> None:
    """
    在远端 Colab 内核中无头传播 Google Drive OAuth 凭据并挂载 /content/drive。
    若该账号首次挂载需要浏览器授权 DriveFS，会自动弹出授权页并轮询等待授权完成后自动闭环挂载。
    """
    failure = ""
    try:
        client = _require_client()
        creds = _load_non_interactive_credentials()
        assert creds is not None
        authed_http = AuthorizedSession(creds)

        sess = _refresh_endpoint_session(args.endpoint)
        # 使用独立 session_name 隔离挂载内核会话，绝不阻塞 serve-bridge 上的状态轮询与 ComfyUI 转发
        runtime = ColabRuntime(sess.url, sess.token, session_name="anima_forge_mount", history=colab_state.history)
        confirmed = threading.Event()

        def wait_for_confirmation():
            if os.read(sys.stdin.fileno(), 64).strip() == b"confirmed":
                confirmed.set()

        def _parse_prop(resp: Any) -> Dict[str, Any]:
            txt = getattr(resp, "text", "") or ""
            for cand in (txt, txt.split("\n", 1)[-1], txt.rsplit("\n", 1)[-1]):
                cand = cand.strip()
                if not cand:
                    continue
                try:
                    obj = json.loads(cand)
                    if isinstance(obj, dict):
                        return obj
                except ValueError:
                    continue
            return {}

        def _post_propagation(prop_url: str, params_dict: Dict[str, str], xsrf_tok: str) -> Dict[str, Any]:
            r_post = authed_http.request(
                "POST",
                prop_url,
                params=params_dict,
                headers={"x-goog-colab-token": xsrf_tok},
                files={"file_id": (None, "empty.ipynb")}, timeout=20,
            )
            if r_post.status_code != 200:
                raise RuntimeError(f"Drive 授权请求失败 (HTTP {r_post.status_code})")
            return _parse_prop(r_post)

        def propagate():
            prop_url = f"{client.colab_domain}/tun/m/credentials-propagation/{sess.endpoint}"
            base_params = {
                "authuser": "0",
                "authtype": "dfs_ephemeral",
                "version": "2",
                "dryrun": "true",
                "propagate": "true",
                "record": "false",
            }

            r_get = authed_http.request("GET", prop_url, params=base_params, timeout=15)
            tok = _parse_prop(r_get).get("token")
            if not tok:
                raise RuntimeError(f"无法启动 Drive 授权 (HTTP {r_get.status_code})")
            preview = _post_propagation(prop_url, base_params, tok)
            if not preview.get("success"):
                uri = preview.get("unauthorized_redirect_uri")
                if not uri:
                    raise RuntimeError("Drive 授权预检失败，请重新挂载")
                emit_json({"event": "drive_auth_url", "ok": True, "auth_url": uri})
                threading.Thread(target=wait_for_confirmation, daemon=True).start()
                # 自动短间隔轮询授权生效（兼容用户点击网页「允许」后免回面板二次确认，不再硬等 45s，也给足 120s 选号时间）
                auth_deadline = time.time() + 120.0
                result: Dict[str, Any] = {}
                while time.time() < auth_deadline:
                    confirmed.wait(2.5)
                    confirmed.clear()
                    r_tok = authed_http.request("GET", prop_url, params=base_params, timeout=15)
                    fresh_tok = _parse_prop(r_tok).get("token") or tok
                    result = _post_propagation(prop_url, dict(base_params, dryrun="false"), fresh_tok)
                    if not result.get("unauthorized_redirect_uri") and result.get("success") is not False and not result.get("error"):
                        break
            else:
                result = _post_propagation(prop_url, dict(base_params, dryrun="false"), tok)
            if result.get("unauthorized_redirect_uri") or result.get("success") is False or result.get("error"):
                raise RuntimeError("Google 未确认 Drive 授权，请使用同一账号重新挂载")
            emit_json({"event": "drive_mounting"})

        def drivefs_hook(deserialize_msg: Dict[str, Any], wsclient: Any) -> bool:
            nonlocal failure
            content = deserialize_msg.get("content", {})
            if content.get("request", {}).get("authType") != "dfs_ephemeral":
                return False
            msg_id = deserialize_msg.get("metadata", {}).get("colab_msg_id")
            try:
                propagate()
            except RuntimeError as exc:
                failure = str(exc)
            except Exception:
                failure = "Drive 授权请求异常，请检查网络后重新挂载"
            # 即使授权失败也要解除内核等待。
            reply = wsclient.session.msg(
                "input_reply",
                {"value": {"type": "colab_reply", "colab_msg_id": msg_id}},
            )
            if "header" in deserialize_msg:
                reply["parent_header"] = deserialize_msg["header"]
            wsclient.stdin_channel.send(reply)
            return True

        runtime.colab_request_hook = drivefs_hook
        try:
            code = (
                "import os\n"
                "if not os.path.isdir('/content/drive/MyDrive'):\n"
                "    from google.colab import drive\n"
                "    drive.mount('/content/drive')\n"
                "print('ANIMA_DRIVE_OK:', os.path.isdir('/content/drive/MyDrive') and os.access('/content/drive/MyDrive', os.R_OK))\n"
            )
            outputs = runtime.execute_code(code, allow_stdin=True, timeout=200)
            out_text = "".join(o.get("text", "") for o in outputs)
            mounted = "ANIMA_DRIVE_OK: True" in out_text
            emit_json(
                {
                    "ok": mounted,
                    "mounted": mounted,
                    "error": "" if mounted else failure or "云端 MyDrive 仍不可读，请重新挂载",
                }
            )
        finally:
            runtime.stop()
    except Exception as exc:
        emit_json({"ok": False, "mounted": False, "error": failure or "云端挂载会话失败，请重试"}, exit_code=1)


def cmd_upload_file(args: argparse.Namespace) -> None:
    """
    通过 Jupyter Contents API 6 路并发 512KB 分片高速直传本地文件（如本机云盘目录中的 87MB LoRA）至远端实例，
    并在远端原子合并与字节级校验，无需二次 Google Drive 网页授权且彻底杜绝大块写超时。
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    try:
        local_p = args.local_path
        if not os.path.isfile(local_p):
            emit_json({"ok": False, "error": f"本地文件不存在: {local_p}"}, exit_code=1)
            return

        sess = _refresh_endpoint_session(args.endpoint)
        contents = ContentsClient(sess)
        root_items = [x.get("name") for x in (contents.list_dir("").get("content") or [])]
        has_content_dir = "content" in root_items

        clean_remote = args.remote_path.replace("\\", "/").lstrip("/")
        if clean_remote.startswith("content/"):
            abs_remote = "/" + clean_remote
            prefix = "content/" if has_content_dir else ""
        else:
            abs_remote = "/content/" + clean_remote
            prefix = "content/" if has_content_dir else ""

        file_size = os.path.getsize(local_p)
        part_tag = f"_af_parts_{uuid.uuid4().hex[:8]}"
        remote_parts_dir = f"/content/{part_tag}"

        def _exec_helper(py_code: str) -> str:
            rt = ColabRuntime(sess.url, sess.token, session_name="anima_forge_uploader")
            try:
                outs = rt.execute_code(py_code, timeout=45)
                return "".join(o.get("text", "") for o in outs)
            finally:
                try:
                    rt.stop()
                except Exception:
                    pass

        chk_out = _exec_helper(
            f"import os; p={abs_remote!r}; "
            f"os.makedirs(os.path.dirname(p), exist_ok=True); "
            f"os.makedirs({remote_parts_dir!r}, exist_ok=True); "
            f"print('EXISTING_SZ=' + str(os.path.getsize(p) if os.path.isfile(p) else -1))"
        )
        if f"EXISTING_SZ={file_size}" in chk_out:
            _exec_helper(f"import shutil; shutil.rmtree({remote_parts_dir!r}, ignore_errors=True)")
            emit_json({"ok": True, "remote_path": abs_remote, "size_mb": round(file_size / 1048576, 2), "cached": True})
            return

        chunk_size = 512 * 1024
        chunks = []
        with open(local_p, "rb") as f:
            idx = 0
            while True:
                buf = f.read(chunk_size)
                if not buf:
                    break
                chunks.append((idx, buf))
                idx += 1

        base_url = sess.url.rstrip("/")
        tok = sess.token

        def _put_part(part_idx: int, raw_bytes: bytes) -> None:
            pname = f"part_{part_idx:04d}.bin"
            rel_p = f"{prefix}{part_tag}/{pname}"
            url = f"{base_url}/api/contents/{rel_p}"
            params = {"authuser": "0", "colab-runtime-proxy-token": tok}
            payload = {
                "name": pname,
                "path": rel_p,
                "type": "file",
                "format": "base64",
                "content": base64.b64encode(raw_bytes).decode("ascii"),
            }
            for attempt in range(4):
                try:
                    r = requests.put(url, params=params, json=payload, timeout=(10, 30))
                    r.raise_for_status()
                    return
                except Exception as exc:
                    if attempt == 3:
                        raise RuntimeError(f"分片 {part_idx} 上传失败: {exc}") from exc
                    time.sleep(0.8 * (attempt + 1))

        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(_put_part, i, b) for i, b in chunks]
            for fut in as_completed(futs):
                fut.result()

        merge_out = _exec_helper(
            "import glob, os, shutil\n"
            f"dst = {abs_remote!r}\n"
            f"pdir = {remote_parts_dir!r}\n"
            "parts = sorted(glob.glob(os.path.join(pdir, 'part_*.bin')))\n"
            "tmp_dst = dst + '.tmp'\n"
            "with open(tmp_dst, 'wb') as out_f:\n"
            "    for p in parts:\n"
            "        with open(p, 'rb') as in_f:\n"
            "            shutil.copyfileobj(in_f, out_f)\n"
            "os.replace(tmp_dst, dst)\n"
            "shutil.rmtree(pdir, ignore_errors=True)\n"
            "print('MERGED_SZ=' + str(os.path.getsize(dst)))\n"
        )
        if f"MERGED_SZ={file_size}" not in merge_out:
            raise RuntimeError(f"远端合并大小校验未通过: {merge_out}")

        emit_json(
            {
                "ok": True,
                "remote_path": abs_remote,
                "size_mb": round(file_size / (1024 * 1024), 2),
            }
        )
    except Exception as exc:
        emit_json({"ok": False, "error": f"直传文件至 Colab 失败: {exc}"}, exit_code=1)


def cmd_bootstrap_daemon(args: argparse.Namespace) -> None:
    """将 remote_daemon.py 注入远端并以 start_new_session=True 独立后台拉起 :8189 服务。"""
    try:
        sess = _refresh_endpoint_session(args.endpoint)
        with open(args.daemon_file, "rb") as f:
            b64_src = base64.b64encode(f.read()).decode("ascii")

        boot_code = f"""
import base64, os, subprocess, sys, time, urllib.request

daemon_path = "/content/anima_forge_daemon.py"
raw = base64.b64decode("{b64_src}")
with open(daemon_path, "wb") as f:
    f.write(raw)

def is_alive():
    try:
        with urllib.request.urlopen("http://127.0.0.1:8189/status", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False

if not is_alive():
    log_f = open("/content/anima_forge_daemon.log", "ab")
    subprocess.Popen(
        [sys.executable, daemon_path],
        stdout=log_f,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    for _ in range(20):
        if is_alive():
            break
        time.sleep(0.5)

print("ANIMA_DAEMON_ALIVE:", is_alive())
"""
        runtime = ColabRuntime(sess.url, sess.token, session_name=sess.name, history=colab_state.history)
        try:
            outputs = runtime.execute_code(boot_code, timeout=45)
            out_text = "".join(o.get("text", "") for o in outputs)
            alive = "ANIMA_DAEMON_ALIVE: True" in out_text
            emit_json({"ok": alive, "daemon_alive": alive, "endpoint": sess.endpoint, "output": out_text[-600:]})
        finally:
            runtime.stop()
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)}, exit_code=1)


def cmd_serve_bridge(args: argparse.Namespace) -> None:
    """
    在本机 127.0.0.1:<随机空闲端口> 启动零公网暴露的持久化 Jupyter Kernel HTTP-over-WS 桥接器。
    路由规则: /target/<remote_port>/<remote_path...> -> Colab 实例 127.0.0.1:<remote_port>/<remote_path...>
    持久复用同一条加密 WebSocket 连接（平均延迟 ~290ms），内置每 5 分钟 keep-alive 保活与断线无感重连。
    """
    sess = _refresh_endpoint_session(args.endpoint)
    ws_lock = threading.RLock()
    state_holder: Dict[str, Any] = {
        "endpoint": sess.endpoint,
        "url": sess.url,
        "token": sess.token,
        "refreshed_at": time.time(),
        "rt": None,
    }

    def _close_rt() -> None:
        rt = state_holder.get("rt")
        state_holder["rt"] = None
        if rt is not None:
            try:
                rt.stop()
            except Exception:
                pass

    def _get_or_create_rt(force_reconnect: bool = False) -> ColabRuntime:
        with ws_lock:
            need_token_refresh = force_reconnect or (time.time() - state_holder["refreshed_at"] >= 2400)
            if need_token_refresh:
                _close_rt()
                updated = _refresh_endpoint_session(state_holder["endpoint"])
                state_holder["url"] = updated.url
                state_holder["token"] = updated.token
                state_holder["refreshed_at"] = time.time()

            if state_holder["rt"] is None:
                state_holder["rt"] = ColabRuntime(
                    state_holder["url"],
                    state_holder["token"],
                    session_name=SESSION_ALIAS,
                )
            return state_holder["rt"]

    def keep_alive_loop() -> None:
        while True:
            time.sleep(270)
            try:
                with ws_lock:
                    rt = _get_or_create_rt(force_reconnect=False)
                    rt.execute_code("1+1", timeout=15)
            except Exception:
                with ws_lock:
                    _close_rt()

    threading.Thread(target=keep_alive_loop, daemon=True).start()

    def forward_via_persistent_ws(
        method: str, port: int, sub_path: str, headers: Dict[str, str], body: bytes
    ) -> tuple[int, str, bytes]:
        """通过持久复用的 Jupyter Kernel WebSocket 在远端环回执行 HTTP 调用（< 16MB）。"""
        b64_body = base64.b64encode(body).decode("ascii")
        safe_headers = {
            k: v
            for k, v in headers.items()
            if k.lower() in ("content-type", "accept")
        }
        code = (
            "import base64, json, urllib.request, urllib.error\n"
            f"_b = base64.b64decode('{b64_body}') if '{b64_body}' else None\n"
            f"_req = urllib.request.Request('http://127.0.0.1:{port}{sub_path}', data=_b, headers={json.dumps(safe_headers)}, method='{method}')\n"
            "try:\n"
            "    with urllib.request.urlopen(_req, timeout=120) as _r:\n"
            "        _raw = _r.read()\n"
            "        _ct = _r.headers.get('Content-Type', 'application/octet-stream')\n"
            "        print('ANIMA_WS_RESP:' + json.dumps({'status': _r.status, 'ct': _ct, 'b64': base64.b64encode(_raw).decode('ascii')}))\n"
            "except urllib.error.HTTPError as _e:\n"
            "    _raw = _e.read()\n"
            "    _ct = _e.headers.get('Content-Type', 'application/json') if _e.headers else 'application/json'\n"
            "    print('ANIMA_WS_RESP:' + json.dumps({'status': _e.code, 'ct': _ct, 'b64': base64.b64encode(_raw).decode('ascii')}))\n"
            "except Exception as _ex:\n"
            "    _err = json.dumps({'ok': False, 'error': str(_ex)}).encode('utf-8')\n"
            "    print('ANIMA_WS_RESP:' + json.dumps({'status': 502, 'ct': 'application/json', 'b64': base64.b64encode(_err).decode('ascii')}))\n"
        )

        exec_timeout = 25 if sub_path.startswith("/status") else 120
        last_err: Optional[Exception] = None
        for attempt in range(2):
            with ws_lock:
                try:
                    rt = _get_or_create_rt(force_reconnect=(attempt > 0))
                    outs = rt.execute_code(code, timeout=exec_timeout)
                    full_txt = "".join(o.get("text", "") for o in outs)
                    for line in full_txt.splitlines():
                        if line.startswith("ANIMA_WS_RESP:"):
                            pkt = json.loads(line[len("ANIMA_WS_RESP:") :])
                            return int(pkt["status"]), str(pkt["ct"]), base64.b64decode(pkt["b64"])
                    raise RuntimeError(f"Kernel WS 未返回有效响应帧: {full_txt[-300:]}")
                except Exception as exc:
                    last_err = exc
                    _close_rt()
        raise RuntimeError(f"HTTP-over-WS 转发失败: {last_err}")

    def try_fast_contents_image_fetch(sub_path: str) -> Optional[tuple[int, str, bytes]]:
        """对 ComfyUI :8188/view 高清大图拉取优先走 HTTP Contents API 直拉，彻底规避 >1MB WebSocket 帧瓶颈。"""
        try:
            parsed = urllib.parse.urlparse(sub_path)
            if parsed.path != "/view":
                return None
            qs = urllib.parse.parse_qs(parsed.query)
            fname = os.path.basename((qs.get("filename") or [""])[0])
            if not fname:
                return None
            subfolder = (qs.get("subfolder") or [""])[0].strip("/\\")
            folder_type = (qs.get("type") or ["output"])[0]
            if folder_type not in ("output", "temp", "input"):
                return None

            cur_sess = SessionState(
                name=SESSION_ALIAS,
                token=state_holder["token"],
                url=state_holder["url"],
                endpoint=state_holder["endpoint"],
            )
            cc = ContentsClient(cur_sess)
            rel_parts = ["content", "ComfyUI", folder_type]
            if subfolder:
                rel_parts.append(subfolder)
            rel_parts.append(fname)
            rel_path = "/".join(rel_parts)
            data = cc._request("GET", rel_path, params={"content": "1"})
            if data.get("format") == "base64" and data.get("content"):
                raw_bytes = base64.b64decode(data["content"])
                ext = os.path.splitext(fname)[1].lower()
                mime = "image/webp" if ext == ".webp" else ("image/jpeg" if ext in (".jpg", ".jpeg") else "image/png")
                return 200, mime, raw_bytes
        except Exception:
            return None
        return None

    class BridgeHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _handle_all(self, method: str) -> None:
            if self.path == "/bridge/health":
                raw = json.dumps({"ok": True, "endpoint": state_holder["endpoint"]}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if not self.path.startswith("/target/"):
                self.send_error(404, "Expected /target/<port>/<path>")
                return

            rest = self.path[len("/target/") :]
            slash_idx = rest.find("/")
            if slash_idx == -1:
                port_str, sub_path = rest, "/"
            else:
                port_str, sub_path = rest[:slash_idx], rest[slash_idx:]
            remote_port = int(port_str)

            length = int(self.headers.get("Content-Length", "0") or "0")
            if length > 16 * 1024 * 1024:
                self.send_error(413, "Payload > 16MB; use Google Drive sync for large weights/datasets")
                return
            body = self.rfile.read(length) if length > 0 else b""

            if method == "GET" and remote_port == 8188 and sub_path.startswith("/view?"):
                fast_hit = try_fast_contents_image_fetch(sub_path)
                if fast_hit is not None:
                    status_code, content_type, resp_bytes = fast_hit
                    self.send_response(status_code)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(resp_bytes)))
                    self.end_headers()
                    self.wfile.write(resp_bytes)
                    return

            try:
                status_code, content_type, resp_bytes = forward_via_persistent_ws(
                    method, remote_port, sub_path, dict(self.headers), body
                )
            except Exception as ws_exc:
                err_raw = json.dumps({"ok": False, "error": str(ws_exc)}, ensure_ascii=False).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(err_raw)))
                self.end_headers()
                self.wfile.write(err_raw)
                return

            self.send_response(status_code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.end_headers()
            self.wfile.write(resp_bytes)

        def do_GET(self) -> None:
            self._handle_all("GET")

        def do_POST(self) -> None:
            self._handle_all("POST")

    httpd = ThreadingHTTPServer(("127.0.0.1", int(args.port)), BridgeHandler)
    actual_port = httpd.server_address[1]
    emit_json(
        {
            "ok": True,
            "bridge_url": f"http://127.0.0.1:{actual_port}",
            "port": actual_port,
            "endpoint": state_holder["endpoint"],
        }
    )
    httpd.serve_forever()


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Anima Forge Colab Bridge")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("session")
    sub.add_parser("status")
    sub.add_parser("login")

    p_assign = sub.add_parser("assign")
    p_assign.add_argument("--gpu", default="T4")
    p_assign.add_argument("--high-mem", action="store_true")

    p_adopt = sub.add_parser("adopt")
    p_adopt.add_argument("--endpoint", default="")

    p_unassign = sub.add_parser("unassign")
    p_unassign.add_argument("--endpoint", default="")

    p_mount = sub.add_parser("mount-drive")
    p_mount.add_argument("--endpoint", default="")

    p_boot = sub.add_parser("bootstrap-daemon")
    p_boot.add_argument("--endpoint", default="")
    p_boot.add_argument("--daemon-file", required=True)

    p_up = sub.add_parser("upload-file")
    p_up.add_argument("--endpoint", default="")
    p_up.add_argument("--local-path", required=True)
    p_up.add_argument("--remote-path", required=True)

    p_bridge = sub.add_parser("serve-bridge")
    p_bridge.add_argument("--endpoint", default="")
    p_bridge.add_argument("--port", type=int, default=0)

    return p


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    dispatch = {
        "session": cmd_session,
        "status": cmd_status,
        "login": cmd_login,
        "assign": cmd_assign,
        "adopt": cmd_adopt,
        "unassign": cmd_unassign,
        "mount-drive": cmd_mount_drive,
        "bootstrap-daemon": cmd_bootstrap_daemon,
        "upload-file": cmd_upload_file,
        "serve-bridge": cmd_serve_bridge,
    }
    dispatch[args.cmd](args)


if __name__ == "__main__":
    main()

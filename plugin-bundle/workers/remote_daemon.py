#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Anima Forge — Colab 远端单卡双态守护进程 (GPU Switcher + 云盘权重复用 + Watchdog)
仅监听实例本地 127.0.0.1:8189，零公网暴露，通过官方认证通道与本机 MCP Server 通信。
"""

from __future__ import annotations

import base64
import glob
import json
import os
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

WORK_ROOT = "/content" if os.path.exists("/content") else os.path.abspath("./anima_forge_remote")
COMFY_DIR = os.path.join(WORK_ROOT, "ComfyUI")
COMFY_VENV = os.path.join(WORK_ROOT, "comfy_env")
SD_SCRIPTS_DIR = os.path.join(WORK_ROOT, "sd-scripts")
TRAIN_VENV = os.path.join(WORK_ROOT, "anima_train_env")
MODEL_STAGING_DIR = os.path.join(WORK_ROOT, "anima_models")
DAEMON_PORT = int(os.environ.get("ANIMA_DAEMON_PORT", "8189"))
COMFY_PORT = int(os.environ.get("ANIMA_COMFY_PORT", "8188"))

# 默认同时扫描 Anima-Forge 主目录与已有的 Anima_LoRA_蓝海晴 共享资产目录，实现 100% 零下载复用
DEFAULT_DRIVE_ROOTS = [
    "/content/drive/MyDrive/Anima-Forge",
    "/content/drive/MyDrive/Anima_LoRA_蓝海晴",
]

ANIMA_SPLIT_MAP = {
    "anima-base-v1.0.safetensors": ("split_files/diffusion_models/anima-base-v1.0.safetensors", "diffusion_models"),
    "anima-aesthetic-v1.1.safetensors": ("split_files/diffusion_models/anima-aesthetic-v1.1.safetensors", "diffusion_models"),
    "anima-turbo-v1.2b.safetensors": ("split_files/diffusion_models/anima-turbo-v1.2b.safetensors", "diffusion_models"),
    "qwen_3_06b_base.safetensors": ("split_files/text_encoders/qwen_3_06b_base.safetensors", "text_encoders"),
    "qwen_image_vae.safetensors": ("split_files/vae/qwen_image_vae.safetensors", "vae"),
}


class DaemonState:
    """维护单卡双态状态机、进程句柄、训练遥测与 Watchdog 计时器。"""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.mode: str = "idle"  # idle | provisioning | ready_inference | switching | ready_training | switching_back | error
        self.status_message: str = "守护进程已就绪，等待指令"
        self.last_error: Optional[str] = None
        self.drive_roots: List[str] = list(DEFAULT_DRIVE_ROOTS)
        self.primary_drive_root: str = DEFAULT_DRIVE_ROOTS[0]
        self.hf_endpoint: str = ""

        self.comfy_proc: Optional[subprocess.Popen] = None
        self.train_proc: Optional[subprocess.Popen] = None
        self.logs: List[str] = []

        # 推理节点级实时遥测（通过本地 127.0.0.1:8188/ws 捕获，驱动前端单趟分段加权进度）
        self.infer_job: Dict[str, Any] = {
            "active": False,
            "prompt_id": "",
            "node": None,
            "step": 0,
            "max_steps": 0,
            "updated_at": 0.0,
        }

        # 训练遥测数据
        self.train_job: Dict[str, Any] = {
            "active": False,
            "output_name": "",
            "step": 0,
            "total_steps": 0,
            "epoch": 0,
            "total_epochs": 0,
            "loss": None,
            "loss_history": [],
            "lr": None,
            "started_at": None,
            "finished_at": None,
            "checkpoints": [],
            "samples": [],
            "auto_unassign_after_train": False,
        }

        # Watchdog 看门狗设置（防白烧 CU）
        self.last_activity_ts: float = time.time()
        self.idle_timeout_minutes: int = 35
        self.watchdog_enabled: bool = True

    def touch(self) -> None:
        with self.lock:
            self.last_activity_ts = time.time()

    def log(self, line: str) -> None:
        ts = time.strftime("%H:%M:%S")
        entry = f"[{ts}] {line.rstrip()}"
        print(entry, flush=True)
        with self.lock:
            self.logs.append(entry)
            if len(self.logs) > 400:
                self.logs = self.logs[-400:]


STATE = DaemonState()


def query_gpu_info() -> Dict[str, Any]:
    """查询当前 Colab GPU 型号、显存占用与算力架构。"""
    try:
        res = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,compute_cap,utilization.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if res.returncode == 0 and res.stdout.strip():
            parts = [p.strip() for p in res.stdout.strip().splitlines()[0].split(",")]
            return {
                "available": True,
                "name": parts[0],
                "vram_used_mb": int(float(parts[1])) if len(parts) > 1 else 0,
                "vram_total_mb": int(float(parts[2])) if len(parts) > 2 else 0,
                "compute_cap": parts[3] if len(parts) > 3 else "7.5",
                "utilization_pct": int(float(parts[4])) if len(parts) > 4 else 0,
            }
    except Exception:
        pass
    return {"available": False, "name": "CPU / Unknown", "vram_used_mb": 0, "vram_total_mb": 0}


def scan_drive_assets(roots: Optional[List[str]] = None) -> Dict[str, Any]:
    """扫描多个 Google Drive 共享目录中已缓存的 Anima 底模与 LoRA 权重。"""
    search_roots = roots or STATE.drive_roots
    drive_mounted = os.path.isdir("/content/drive/MyDrive")
    found_bases: Dict[str, Dict[str, Any]] = {}
    found_loras: Dict[str, Dict[str, Any]] = {}

    for root in search_roots:
        if not root or not os.path.isdir(root):
            continue
        # 扫描 base_models 下的 safetensors
        for p in glob.glob(os.path.join(root, "base_models", "**", "*.safetensors"), recursive=True):
            fname = os.path.basename(p)
            size_mb = round(os.path.getsize(p) / (1024 * 1024), 1)
            if size_mb > 10 and fname not in found_bases:
                found_bases[fname] = {"name": fname, "path": p, "size_mb": size_mb, "source_root": root}

        # 扫描 comfyui_format 与 loras 下的 LoRA 权重（排除未转换键名的 sd_scripts_format）
        lora_candidates = (
            glob.glob(os.path.join(root, "*", "comfyui_format", "*.safetensors"))
            + glob.glob(os.path.join(root, "loras", "*.safetensors"))
            + glob.glob(os.path.join(root, "models", "loras", "*.safetensors"))
        )
        for p in sorted(lora_candidates, key=os.path.getmtime):
            fname = os.path.basename(p)
            size_mb = round(os.path.getsize(p) / (1024 * 1024), 1)
            found_loras[fname] = {
                "name": fname,
                "path": p,
                "size_mb": size_mb,
                "mtime": os.path.getmtime(p),
                "source_root": root,
            }

    # 同时检查实例本地 ComfyUI 已装载的权重
    local_dits = [
        os.path.basename(p)
        for p in glob.glob(os.path.join(COMFY_DIR, "models", "diffusion_models", "*.safetensors"))
    ]
    local_loras = [
        os.path.basename(p)
        for p in glob.glob(os.path.join(COMFY_DIR, "models", "loras", "*.safetensors"))
    ]

    return {
        "drive_mounted": drive_mounted,
        "drive_roots": search_roots,
        "drive_base_models": list(found_bases.values()),
        "drive_loras": list(found_loras.values()),
        "local_diffusion_models": sorted(local_dits),
        "local_loras": sorted(local_loras),
    }


def terminate_process_tree(proc: Optional[subprocess.Popen], name: str) -> None:
    """优雅终止子进程组并确保 GPU 显存完全腾空。"""
    if proc is None or proc.poll() is not None:
        return
    STATE.log(f"⏹️ 正在停止 {name} (PID={proc.pid}) 并释放显存...")
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:
        proc.terminate()
    for _ in range(20):
        if proc.poll() is not None:
            break
        time.sleep(0.5)
    if proc.poll() is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            proc.kill()
    time.sleep(1.5)


def run_logged_cmd(cmd: List[str], cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None) -> None:
    run_env = (env or os.environ).copy()
    run_env["PYTHONNOUSERSITE"] = "1"
    run_env["PYTHONUNBUFFERED"] = "1"
    STATE.log("▶ " + " ".join(cmd))
    p = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=run_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    assert p.stdout is not None
    for line in p.stdout:
        if line.strip():
            STATE.log(line)
    ret = p.wait()
    if ret != 0:
        raise RuntimeError(f"命令退出码非零 ({ret}): {' '.join(cmd)}")


def sync_or_download_model(fname: str, dst_dir: str, cache_to_drive: bool = True) -> str:
    """优先从云盘多目录缓存拷入高速盘（空间不足时自动软链），未命中才走 HuggingFace 拉取。"""
    rel_file, _ = ANIMA_SPLIT_MAP[fname]
    os.makedirs(dst_dir, exist_ok=True)
    dst_path = os.path.join(dst_dir, fname)

    if os.path.exists(dst_path) and os.path.getsize(dst_path) > 10 * 1024 * 1024:
        STATE.log(f"⏭️ 实例高速盘已就绪: {fname}")
        return dst_path

    assets = scan_drive_assets()
    drive_hit = next((item["path"] for item in assets["drive_base_models"] if item["name"] == fname), None)

    if drive_hit and os.path.exists(drive_hit):
        need_bytes = os.path.getsize(drive_hit)
        free_bytes = shutil.disk_usage(WORK_ROOT).free
        # 留出至少 6GB 本地实例余量，充足则拷入 NVMe 提速，否则零拷贝软链
        if free_bytes - need_bytes > 6 * (1024 ** 3):
            STATE.log(f"☁️⚡ 命中云盘已有权重 ({drive_hit})，正在拷入本地 NVMe 高速盘...")
            shutil.copy2(drive_hit, dst_path)
        else:
            STATE.log(f"☁️🔗 命中云盘已有权重，本地盘空间紧张，采用零拷贝软链接: {fname}")
            if os.path.lexists(dst_path):
                os.remove(dst_path)
            os.symlink(drive_hit, dst_path)
        return dst_path

    STATE.log(f"⬇️ 云盘未找到 {fname}，正在从 HuggingFace (circlestone-labs/Anima) 高速拉取...")
    if STATE.hf_endpoint:
        os.environ["HF_ENDPOINT"] = STATE.hf_endpoint
    else:
        os.environ.pop("HF_ENDPOINT", None)

    run_logged_cmd([sys.executable, "-m", "pip", "install", "-q", "-U", "huggingface_hub"])
    from huggingface_hub import hf_hub_download

    os.makedirs(MODEL_STAGING_DIR, exist_ok=True)
    dl_path = hf_hub_download(repo_id="circlestone-labs/Anima", filename=rel_file, local_dir=MODEL_STAGING_DIR)
    shutil.move(dl_path, dst_path)

    if cache_to_drive and os.path.isdir("/content/drive/MyDrive"):
        target_root = STATE.primary_drive_root
        drive_save_p = os.path.join(target_root, "base_models", rel_file)
        try:
            if shutil.disk_usage("/content/drive/MyDrive").free - os.path.getsize(dst_path) > int(1.5 * (1024 ** 3)):
                os.makedirs(os.path.dirname(drive_save_p), exist_ok=True)
                shutil.copy2(dst_path, drive_save_p)
                STATE.log(f"☁️ 已将新拉取的 {fname} 缓存至云盘: {drive_save_p}")
        except Exception as exc:
            STATE.log(f"⚠️ 写入云盘缓存跳过: {exc}")

    return dst_path


def sync_loras_to_comfy() -> List[str]:
    """将云盘所有目录中的 ComfyUI 格式 LoRA 同步到 ComfyUI/models/loras。"""
    lora_dir = os.path.join(COMFY_DIR, "models", "loras")
    os.makedirs(lora_dir, exist_ok=True)
    assets = scan_drive_assets()
    for item in assets["drive_loras"]:
        src_p = item["path"]
        dst_p = os.path.join(lora_dir, item["name"])
        if not os.path.exists(dst_p) or os.path.getsize(dst_p) != os.path.getsize(src_p):
            shutil.copy2(src_p, dst_p)
            STATE.log(f"✨ 已装载云盘 LoRA: {item['name']} ({item['size_mb']} MB)")
    return sorted(os.path.basename(p) for p in glob.glob(os.path.join(lora_dir, "*.safetensors")))


def ensure_comfyui_installed(variants: List[str]) -> str:
    """使用 uv 快速构建无头 ComfyUI 环境并同步指定 Anima 底模与全部云盘 LoRA。"""
    py_bin = os.path.join(COMFY_VENV, "bin", "python")
    run_logged_cmd([sys.executable, "-m", "pip", "install", "-q", "-U", "uv", "huggingface_hub"])

    if not os.path.exists(os.path.join(COMFY_DIR, "main.py")):
        STATE.log("📥 正在克隆官方最新版 ComfyUI...")
        # 云盘同步可能已创建 models/loras，git 无法直接克隆到非空目录。
        with tempfile.TemporaryDirectory(dir=WORK_ROOT) as staging:
            run_logged_cmd(["git", "clone", "--depth", "1", "https://github.com/comfyanonymous/ComfyUI.git", staging])
            shutil.copytree(staging, COMFY_DIR, dirs_exist_ok=True,
                            copy_function=lambda src, dst: dst if os.path.exists(dst) else shutil.copy2(src, dst))

    if not os.path.exists(py_bin):
        STATE.log("🐍 使用 uv 构建独立 Python 3.11 环境...")
        run_logged_cmd(["uv", "venv", "--python", "3.11", "--seed", COMFY_VENV])
        run_logged_cmd(["uv", "pip", "install", "--python", py_bin, "torch", "torchvision", "torchaudio"])
        run_logged_cmd(["uv", "pip", "install", "--python", py_bin, "-r", os.path.join(COMFY_DIR, "requirements.txt")])

    # 必备 Qwen3 Text Encoder 与 Qwen-Image VAE
    sync_or_download_model("qwen_3_06b_base.safetensors", os.path.join(COMFY_DIR, "models", "text_encoders"))
    sync_or_download_model("qwen_image_vae.safetensors", os.path.join(COMFY_DIR, "models", "vae"))

    target_dits = variants or ["anima-aesthetic-v1.1.safetensors"]
    for dit_name in target_dits:
        if dit_name in ANIMA_SPLIT_MAP:
            sync_or_download_model(dit_name, os.path.join(COMFY_DIR, "models", "diffusion_models"))

    sync_loras_to_comfy()
    return py_bin


def _is_comfy_http_alive() -> bool:
    """探测本地 127.0.0.1:8188 无头 ComfyUI 是否在线（兼容守护进程热重启后无缝接管已有 ComfyUI）。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{COMFY_PORT}/system_stats", timeout=1.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def _is_comfy_queue_busy() -> bool:
    """查询 ComfyUI /queue 是否存在正在执行或排队的生图任务，作为看门狗防误杀双保险。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{COMFY_PORT}/queue", timeout=1.5) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            running = data.get("queue_running") or []
            pending = data.get("queue_pending") or []
            return bool(running or pending)
    except Exception:
        return False


def switch_to_inference_worker(variants: List[str]) -> None:
    """后台线程：停止炼丹（如有）-> 装载模型与新出锅 LoRA -> 启动无头 ComfyUI (:8188)。"""
    try:
        with STATE.lock:
            prev_mode = STATE.mode
            STATE.mode = "switching_back" if prev_mode == "ready_training" else "provisioning"
            STATE.status_message = "正在准备无头 ComfyUI 与云盘 Anima 权重..."
            STATE.last_error = None

        terminate_process_tree(STATE.train_proc, "Anima 训练进程")
        STATE.train_proc = None
        STATE.train_job["active"] = False

        if (STATE.comfy_proc is not None and STATE.comfy_proc.poll() is None) or _is_comfy_http_alive():
            sync_loras_to_comfy()
            with STATE.lock:
                STATE.mode = "ready_inference"
                STATE.status_message = f"无头 ComfyUI 已在线 (127.0.0.1:{COMFY_PORT})"
            STATE.touch()
            return

        py_bin = ensure_comfyui_installed(variants)
        STATE.log(f"🚀 正在启动无头 ComfyUI (127.0.0.1:{COMFY_PORT})...")
        env = os.environ.copy()
        env["PYTHONNOUSERSITE"] = "1"
        env["PYTHONUNBUFFERED"] = "1"
        comfy_log_path = os.path.join(WORK_ROOT, "comfyui.log")
        comfy_log_f = open(comfy_log_path, "a", encoding="utf-8")
        proc = subprocess.Popen(
            [
                py_bin,
                "main.py",
                "--listen",
                "127.0.0.1",
                "--port",
                str(COMFY_PORT),
                "--disable-auto-launch",
            ],
            cwd=COMFY_DIR,
            env=env,
            stdout=comfy_log_f,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        STATE.comfy_proc = proc

        def _pump_comfy_logs(p: subprocess.Popen, log_path: str) -> None:
            try:
                with open(log_path, "r", encoding="utf-8", errors="ignore") as rf:
                    rf.seek(0, os.SEEK_END)
                    while p.poll() is None:
                        ln = rf.readline()
                        if ln:
                            if ln.strip():
                                STATE.log("[ComfyUI] " + ln)
                        else:
                            time.sleep(0.4)
            except Exception:
                pass

        threading.Thread(target=_pump_comfy_logs, args=(proc, comfy_log_path), daemon=True).start()

        # 等待 127.0.0.1:8188/system_stats 就绪
        deadline = time.time() + 150
        ready = False
        while time.time() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"ComfyUI 异常退出 (code={proc.returncode})")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{COMFY_PORT}/system_stats", timeout=2) as resp:
                    if resp.status == 200:
                        ready = True
                        break
            except Exception:
                time.sleep(1.5)

        if not ready:
            raise RuntimeError("等待无头 ComfyUI 启动超时 (150s)")

        with STATE.lock:
            STATE.mode = "ready_inference"
            STATE.status_message = f"Anima 生图引擎已就绪 (127.0.0.1:{COMFY_PORT})"
        STATE.touch()
    except Exception as exc:
        STATE.log(f"❌ 切换到生图模式失败: {exc}")
        with STATE.lock:
            STATE.mode = "error"
            STATE.last_error = str(exc)
            STATE.status_message = f"启动失败: {exc}"


def ensure_trainer_installed() -> tuple[str, Dict[str, str]]:
    """准备 kohya-ss/sd-scripts (anima_train_network.py) 与 Anima-Base 训练三件套。"""
    py_bin = os.path.join(TRAIN_VENV, "bin", "python")
    run_logged_cmd([sys.executable, "-m", "pip", "install", "-q", "-U", "uv", "huggingface_hub"])

    if not os.path.exists(os.path.join(SD_SCRIPTS_DIR, "anima_train_network.py")):
        if os.path.exists(SD_SCRIPTS_DIR):
            shutil.rmtree(SD_SCRIPTS_DIR)
        STATE.log("📥 克隆官方 kohya-ss/sd-scripts (含 anima_train_network.py & 2D VAE 加速)...")
        run_logged_cmd(["git", "clone", "--depth", "1", "-b", "main", "https://github.com/kohya-ss/sd-scripts.git", SD_SCRIPTS_DIR])

    if not os.path.exists(py_bin):
        STATE.log("🐍 构建 Anima LoRA 炼丹专属 Python 3.11 环境...")
        run_logged_cmd(["uv", "venv", "--python", "3.11", "--seed", TRAIN_VENV])
        req_src = os.path.join(SD_SCRIPTS_DIR, "requirements.txt")
        req_clean = os.path.join(WORK_ROOT, "anima_sd_scripts_clean_reqs.txt")
        with open(req_src, "r", encoding="utf-8") as f:
            lines = [ln.rstrip() for ln in f if ln.strip() and not ln.strip().startswith("#") and not ln.strip().startswith("-e")]
        with open(req_clean, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        run_logged_cmd(["uv", "pip", "install", "--python", py_bin, "torch", "torchvision"])
        run_logged_cmd(["uv", "pip", "install", "--python", py_bin, "-r", req_clean, "Pillow", "scipy"])
        run_logged_cmd(["uv", "pip", "install", "--python", py_bin, "--no-deps", "-e", SD_SCRIPTS_DIR])

    models_dir = os.path.join(WORK_ROOT, "anima_base_cache")
    base_dit = sync_or_download_model("anima-base-v1.0.safetensors", models_dir)
    qwen3 = sync_or_download_model("qwen_3_06b_base.safetensors", models_dir)
    vae = sync_or_download_model("qwen_image_vae.safetensors", models_dir)
    return py_bin, {"base_dit": base_dit, "qwen3": qwen3, "vae": vae}


def trigger_colab_unassign(reason: str) -> None:
    """触发 Colab 官方运行时释放接口，保护算力单元不空转。"""
    STATE.log(f"🛡️ Watchdog 触发自动关机释放算力: {reason}")
    try:
        from google.colab import runtime
        runtime.unassign()
    except Exception as exc:
        STATE.log(f"⚠️ google.colab.runtime.unassign 调用失败（可能非 Colab 内核上下文）: {exc}")


def switch_to_training_worker(cfg: Dict[str, Any]) -> None:
    """后台线程：关闭 ComfyUI 释放显存 -> 启动 Anima LoRA 训练 -> 实时转换 ComfyUI 权重并落盘云盘。"""
    try:
        with STATE.lock:
            STATE.mode = "switching"
            STATE.status_message = "正在停止 ComfyUI 腾空显存并准备 Anima 炼丹环境..."
            STATE.last_error = None

        terminate_process_tree(STATE.comfy_proc, "ComfyUI")
        STATE.comfy_proc = None
        if _is_comfy_http_alive():
            subprocess.run(["pkill", "-f", f"main.py.*--port {COMFY_PORT}"], check=False)
            time.sleep(1.5)
        terminate_process_tree(STATE.train_proc, "旧训练任务")

        py_bin, model_paths = ensure_trainer_installed()
        accel_bin = os.path.join(TRAIN_VENV, "bin", "accelerate")

        output_name = str(cfg.get("output_name") or "anima_lora_v1").strip()
        dataset_dir = str(cfg.get("dataset_dir") or os.path.join(STATE.primary_drive_root, "datasets", output_name))
        if not os.path.isdir(dataset_dir):
            raise FileNotFoundError(f"未找到训练集目录: {dataset_dir}")

        num_repeats = int(cfg.get("num_repeats", 5))
        max_epochs = int(cfg.get("max_train_epochs", 10))
        save_every = int(cfg.get("save_every_n_epochs", 2))
        resolution = int(cfg.get("resolution", 1024))
        network_dim = int(cfg.get("network_dim", 32))
        network_alpha = float(cfg.get("network_alpha", 16))
        optimizer = str(cfg.get("optimizer", "AdamW8bit"))
        learning_rate = "1.0" if optimizer == "Prodigy" else str(cfg.get("learning_rate", "8e-5"))
        trigger_word = str(cfg.get("trigger_word", "anima_char")).strip()
        shuffle_tags = bool(cfg.get("shuffle_caption", True))
        auto_unassign = bool(cfg.get("auto_unassign_after_train", False))

        gpu = query_gpu_info()
        cc_major = int(str(gpu.get("compute_cap", "7.5")).split(".")[0] or "7")
        vram_mb = int(gpu.get("vram_total_mb", 15360))
        precision = "bf16" if cc_major >= 8 else "fp16"
        skip_blocks = 28 if (cc_major >= 8 and vram_mb >= 36000) else (14 if (cc_major >= 8 and vram_mb >= 22000) else 0)

        # 将数据集拷入实例本地高速盘训练，避免 FUSE 反复小文件随机读拖慢速度
        local_ds_dir = os.path.join(WORK_ROOT, "datasets", output_name)
        if os.path.exists(local_ds_dir):
            shutil.rmtree(local_ds_dir)
        os.makedirs(local_ds_dir, exist_ok=True)
        img_count = 0
        for fn in os.listdir(dataset_dir):
            if fn.startswith("._"):
                continue
            src_f = os.path.join(dataset_dir, fn)
            if os.path.isfile(src_f):
                shutil.copy2(src_f, os.path.join(local_ds_dir, fn))
                if os.path.splitext(fn)[1].lower() in {".png", ".jpg", ".jpeg", ".webp"}:
                    img_count += 1

        if img_count == 0:
            raise RuntimeError(f"数据集目录中没有任何有效图片: {dataset_dir}")

        out_dir = os.path.join(WORK_ROOT, "outputs", output_name)
        comfy_out_dir = os.path.join(out_dir, "comfyui_format")
        cfg_dir = os.path.join(WORK_ROOT, "configs")
        os.makedirs(out_dir, exist_ok=True)
        os.makedirs(comfy_out_dir, exist_ok=True)
        os.makedirs(cfg_dir, exist_ok=True)

        toml_path = os.path.join(cfg_dir, f"{output_name}.toml")
        toml_text = (
            "[general]\n"
            'caption_extension = ".txt"\n'
            "keep_tokens = 1\n"
            f"shuffle_caption = {'true' if shuffle_tags else 'false'}\n"
            "flip_aug = false\n"
            "color_aug = false\n\n"
            "[[datasets]]\n"
            f"resolution = [{resolution}, {resolution}]\n"
            "batch_size = 1\n"
            "enable_bucket = true\n"
            "min_bucket_reso = 512\n"
            "max_bucket_reso = 1536\n"
            "bucket_reso_steps = 64\n"
            "bucket_no_upscale = true\n\n"
            "  [[datasets.subsets]]\n"
            f"  image_dir = '{local_ds_dir}'\n"
            f"  num_repeats = {num_repeats}\n"
            "  caption_dropout_rate = 0.05\n"
        )
        with open(toml_path, "w", encoding="utf-8") as f:
            f.write(toml_text)

        sample_prompts_path = os.path.join(cfg_dir, f"{output_name}_samples.json")
        sample_prompts = cfg.get("sample_prompts") or [
            {
                "prompt": f"masterpiece, best quality, score_7, safe, {trigger_word}, 1girl, solo, upper body, looking at viewer, gentle smile, sunlit classroom window",
                "negative_prompt": "worst quality, low quality, score_1, score_2, score_3, blurry, outline, white outline, sticker",
                "width": 832,
                "height": 1216,
                "sample_steps": 28,
                "scale": 4.5,
                "flow_shift": 3.0,
                "seed": 42,
            }
        ]
        with open(sample_prompts_path, "w", encoding="utf-8") as f:
            json.dump(sample_prompts, f, ensure_ascii=False, indent=2)

        total_steps = img_count * num_repeats * max_epochs
        with STATE.lock:
            STATE.mode = "ready_training"
            STATE.status_message = f"正在炼制 Anima LoRA: {output_name}"
            STATE.train_job = {
                "active": True,
                "output_name": output_name,
                "step": 0,
                "total_steps": total_steps,
                "epoch": 0,
                "total_epochs": max_epochs,
                "loss": None,
                "loss_history": [],
                "lr": learning_rate,
                "started_at": time.time(),
                "finished_at": None,
                "checkpoints": [],
                "samples": [],
                "auto_unassign_after_train": auto_unassign,
            }

        cmd = [
            accel_bin,
            "launch",
            "--mixed_precision",
            precision,
            "--num_cpu_threads_per_process",
            "2",
            "anima_train_network.py",
            f"--pretrained_model_name_or_path={model_paths['base_dit']}",
            f"--qwen3={model_paths['qwen3']}",
            f"--vae={model_paths['vae']}",
            "--qwen_image_vae_2d",
            f"--dataset_config={toml_path}",
            f"--output_dir={out_dir}",
            f"--output_name={output_name}",
            "--save_model_as=safetensors",
            f"--save_precision={precision}",
            "--network_module=networks.lora_anima",
            f"--network_dim={network_dim}",
            f"--network_alpha={network_alpha}",
            "--network_train_unet_only",
            f"--optimizer_type={optimizer}",
            f"--learning_rate={learning_rate}",
            "--lr_scheduler=cosine",
            f"--lr_warmup_steps={0 if optimizer == 'Prodigy' else 40}",
            "--timestep_sampling=sigmoid",
            "--discrete_flow_shift=1.0",
            f"--max_train_epochs={max_epochs}",
            f"--save_every_n_epochs={save_every}",
            f"--mixed_precision={precision}",
            "--gradient_checkpointing",
            "--cache_latents",
            "--cache_latents_to_disk",
            "--max_data_loader_n_workers=2",
            "--persistent_data_loader_workers",
            "--max_grad_norm=1.0",
            "--seed=42",
            f"--sample_prompts={sample_prompts_path}",
            f"--sample_every_n_epochs={save_every}",
        ]
        if skip_blocks > 0:
            cmd.append(f"--gradient_checkpointing_skip_blocks={skip_blocks}")
        if not shuffle_tags:
            cmd.extend(["--cache_text_encoder_outputs", "--cache_text_encoder_outputs_to_disk"])

        env = os.environ.copy()
        env["PYTHONPATH"] = SD_SCRIPTS_DIR
        env["PYTHONNOUSERSITE"] = "1"
        env["PYTHONUNBUFFERED"] = "1"
        env["MPLBACKEND"] = "Agg"

        proc = subprocess.Popen(
            cmd,
            cwd=SD_SCRIPTS_DIR,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            start_new_session=True,
        )
        STATE.train_proc = proc

        synced_mtimes: Dict[str, float] = {}

        def _sync_artifacts_once() -> None:
            drive_exp = os.path.join(STATE.primary_drive_root, output_name) if os.path.isdir("/content/drive/MyDrive") else ""
            if drive_exp:
                os.makedirs(os.path.join(drive_exp, "comfyui_format"), exist_ok=True)
                os.makedirs(os.path.join(drive_exp, "sd_scripts_format"), exist_ok=True)
                os.makedirs(os.path.join(drive_exp, "samples"), exist_ok=True)
                os.makedirs(os.path.join(STATE.primary_drive_root, "loras"), exist_ok=True)

            ckpts_found: List[str] = []
            for ckpt in sorted(glob.glob(os.path.join(out_dir, "*.safetensors"))):
                mtime = os.path.getmtime(ckpt)
                bname = os.path.basename(ckpt)
                ckpts_found.append(bname)
                if synced_mtimes.get(ckpt) == mtime:
                    continue
                sz1 = os.path.getsize(ckpt)
                time.sleep(0.4)
                if os.path.getsize(ckpt) != sz1 or sz1 == 0:
                    continue
                comfy_ckpt = os.path.join(comfy_out_dir, bname)
                conv = subprocess.run(
                    [py_bin, "-s", "networks/convert_anima_lora_to_comfy.py", ckpt, comfy_ckpt],
                    cwd=SD_SCRIPTS_DIR,
                    env=env,
                    capture_output=True,
                    text=True,
                )
                if conv.returncode != 0 or not os.path.exists(comfy_ckpt):
                    shutil.copy2(ckpt, comfy_ckpt)
                if drive_exp:
                    shutil.copy2(ckpt, os.path.join(drive_exp, "sd_scripts_format", bname))
                    shutil.copy2(comfy_ckpt, os.path.join(drive_exp, "comfyui_format", bname))
                    shutil.copy2(comfy_ckpt, os.path.join(STATE.primary_drive_root, "loras", bname))
                synced_mtimes[ckpt] = mtime
                STATE.log(f"💾 已转换 ComfyUI 兼容权重并同步云盘: {bname}")

            sample_list: List[Dict[str, str]] = []
            sample_dir = os.path.join(out_dir, "sample")
            if os.path.isdir(sample_dir):
                for sp in sorted(glob.glob(os.path.join(sample_dir, "*.png")), key=os.path.getmtime):
                    mtime = os.path.getmtime(sp)
                    bname = os.path.basename(sp)
                    if drive_exp and synced_mtimes.get(sp) != mtime:
                        shutil.copy2(sp, os.path.join(drive_exp, "samples", bname))
                        synced_mtimes[sp] = mtime
                    sample_list.append({"name": bname, "path": sp})

            with STATE.lock:
                STATE.train_job["checkpoints"] = ckpts_found
                STATE.train_job["samples"] = sample_list[-8:]

        step_re = re.compile(r"steps:\s*\d+%\|.*?\|\s*(\d+)/(\d+)")
        loss_re = re.compile(r"avr_loss=([0-9.]+)")
        epoch_re = re.compile(r"epoch\s+(\d+)/(\d+)", re.IGNORECASE)

        last_sync = time.time()
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            STATE.touch()
            clean = raw_line.strip()
            if clean:
                STATE.log("[Trainer] " + clean)
            m_step = step_re.search(clean)
            m_loss = loss_re.search(clean)
            m_ep = epoch_re.search(clean)
            with STATE.lock:
                if m_step:
                    STATE.train_job["step"] = int(m_step.group(1))
                    STATE.train_job["total_steps"] = int(m_step.group(2))
                if m_ep:
                    STATE.train_job["epoch"] = int(m_ep.group(1))
                    STATE.train_job["total_epochs"] = int(m_ep.group(2))
                if m_loss:
                    val = float(m_loss.group(1))
                    STATE.train_job["loss"] = val
                    hist = STATE.train_job["loss_history"]
                    if not hist or hist[-1]["step"] != STATE.train_job["step"]:
                        hist.append({"step": STATE.train_job["step"], "loss": val})
                        if len(hist) > 300:
                            STATE.train_job["loss_history"] = hist[-300:]
            if time.time() - last_sync > 10:
                _sync_artifacts_once()
                last_sync = time.time()

        ret = proc.wait()
        _sync_artifacts_once()
        with STATE.lock:
            STATE.train_job["active"] = False
            STATE.train_job["finished_at"] = time.time()
            if ret == 0:
                STATE.status_message = f"🎉 LoRA 训练完成 ({output_name})，可一键切回 ComfyUI 现场试丹！"
                if auto_unassign:
                    threading.Thread(
                        target=lambda: (time.sleep(5), trigger_colab_unassign("训练完成且权重已确认落盘云盘")),
                        daemon=True,
                    ).start()
            else:
                STATE.mode = "error"
                STATE.last_error = f"训练进程退出码 {ret}"
                STATE.status_message = f"训练异常中止 (exit={ret})"
    except Exception as exc:
        STATE.log(f"❌ 训练任务异常: {exc}")
        with STATE.lock:
            STATE.mode = "error"
            STATE.train_job["active"] = False
            STATE.last_error = str(exc)
            STATE.status_message = f"训练启动失败: {exc}"


def _handle_comfy_ws_message(raw_text: str) -> None:
    """解析 ComfyUI 原生 WebSocket 节点事件，实时同步当前推理所处节点与步进。"""
    try:
        msg = json.loads(raw_text)
    except Exception:
        return
    if not isinstance(msg, dict):
        return

    mtype = msg.get("type")
    data = msg.get("data")
    if not isinstance(data, dict):
        return

    now = time.time()
    with STATE.lock:
        cur = STATE.infer_job
        pid = str(data.get("prompt_id") or cur.get("prompt_id") or "")
        if mtype == "execution_start":
            STATE.last_activity_ts = now
            STATE.infer_job = {
                "active": True,
                "prompt_id": pid,
                "node": "start",
                "step": 0,
                "max_steps": 0,
                "updated_at": now,
            }
        elif mtype == "executing":
            STATE.last_activity_ts = now
            node = data.get("node")
            if node is None:
                STATE.infer_job = {
                    "active": False,
                    "prompt_id": pid,
                    "node": None,
                    "step": cur.get("step", 0),
                    "max_steps": cur.get("max_steps", 0),
                    "updated_at": now,
                }
            else:
                STATE.infer_job = {
                    "active": True,
                    "prompt_id": pid,
                    "node": str(node),
                    "step": 0,
                    "max_steps": 0,
                    "updated_at": now,
                }
        elif mtype == "progress":
            STATE.last_activity_ts = now
            node = data.get("node")
            STATE.infer_job = {
                "active": True,
                "prompt_id": pid,
                "node": str(node) if node is not None else cur.get("node"),
                "step": int(data.get("value") or 0),
                "max_steps": int(data.get("max") or 0),
                "updated_at": now,
            }
        elif mtype in ("execution_cached", "executed"):
            STATE.last_activity_ts = now
        elif mtype in ("execution_error", "execution_interrupted"):
            STATE.last_activity_ts = now
            STATE.infer_job = {
                "active": False,
                "prompt_id": pid,
                "node": "error",
                "step": cur.get("step", 0),
                "max_steps": cur.get("max_steps", 0),
                "updated_at": now,
            }


def _build_masked_ws_frame(opcode: int, payload: bytes = b"") -> bytes:
    """构造客户端发往本地 ComfyUI 的掩码控制帧（用于 Ping/Pong 保活）。"""
    mask_key = os.urandom(4)
    plen = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if plen < 126:
        header.append(0x80 | plen)
    elif plen < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", plen))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", plen))
    masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
    return bytes(header) + mask_key + masked


def comfy_ws_progress_loop() -> None:
    """后台纯标准库 WebSocket 监听线程：订阅 127.0.0.1:8188/ws?clientId=anima-forge-mcp 节点进度。"""
    while True:
        comfy_alive = (STATE.comfy_proc is not None and STATE.comfy_proc.poll() is None) or _is_comfy_http_alive()
        if STATE.mode != "ready_inference" or not comfy_alive:
            time.sleep(1.5)
            continue

        sock: Optional[socket.socket] = None
        try:
            sock = socket.create_connection(("127.0.0.1", COMFY_PORT), timeout=5.0)
            ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
            req = (
                f"GET /ws?clientId=anima-forge-mcp HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{COMFY_PORT}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {ws_key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
            sock.sendall(req)

            raw_hdr = bytearray()
            while b"\r\n\r\n" not in raw_hdr:
                chunk = sock.recv(4096)
                if not chunk:
                    raise EOFError("WebSocket 握手提前断开")
                raw_hdr.extend(chunk)
                if len(raw_hdr) > 32768:
                    raise RuntimeError("WebSocket 响应头过长")

            sep_idx = raw_hdr.index(b"\r\n\r\n")
            hdr_head = bytes(raw_hdr[:sep_idx]).splitlines()[0]
            if b" 101 " not in hdr_head:
                raise RuntimeError("WebSocket 升级未返回 101")

            buf = bytearray(raw_hdr[sep_idx + 4 :])
            sock.settimeout(25.0)

            def _recv_exact(n: int, allow_idle_ping: bool = False) -> bytes:
                while len(buf) < n:
                    try:
                        chunk = sock.recv(8192)
                    except socket.timeout:
                        if allow_idle_ping and len(buf) == 0:
                            sock.sendall(_build_masked_ws_frame(0x9, b"af"))
                            continue
                        raise
                    if not chunk:
                        raise EOFError("WebSocket 连接关闭")
                    buf.extend(chunk)
                out = bytes(buf[:n])
                del buf[:n]
                return out

            frag_opcode = 0
            frag_buf = bytearray()

            while STATE.mode == "ready_inference":
                b0, b1 = _recv_exact(2, allow_idle_ping=True)
                fin = (b0 & 0x80) != 0
                opcode = b0 & 0x0F
                masked = (b1 & 0x80) != 0
                plen = b1 & 0x7F

                if plen == 126:
                    (plen,) = struct.unpack("!H", _recv_exact(2))
                elif plen == 127:
                    (plen,) = struct.unpack("!Q", _recv_exact(8))

                if plen > 32 * 1024 * 1024:
                    raise RuntimeError("单帧体积超出安全上限")

                mask_key = _recv_exact(4) if masked else b""
                payload = _recv_exact(plen) if plen > 0 else b""
                if masked and payload:
                    payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

                # 控制帧可穿插在分片之间
                if opcode == 0x8:
                    break
                if opcode == 0x9:
                    sock.sendall(_build_masked_ws_frame(0xA, payload[:125]))
                    continue
                if opcode == 0xA:
                    continue

                if opcode in (0x1, 0x2):
                    frag_opcode = opcode
                    frag_buf.clear()
                    if frag_opcode == 0x1:
                        frag_buf.extend(payload)
                elif opcode == 0x0 and frag_opcode == 0x1:
                    frag_buf.extend(payload)

                if fin and frag_opcode == 0x1:
                    text = frag_buf.decode("utf-8", errors="ignore")
                    frag_buf.clear()
                    frag_opcode = 0
                    _handle_comfy_ws_message(text)
                elif fin:
                    frag_opcode = 0
                    frag_buf.clear()
        except Exception:
            time.sleep(1.5)
        finally:
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass


def watchdog_loop() -> None:
    """后台看门狗：空闲超时自动释放 Colab 运行时，防止忘记关机白烧 CU。"""
    while True:
        time.sleep(30)
        queue_busy = STATE.mode == "ready_inference" and _is_comfy_queue_busy()
        with STATE.lock:
            if not STATE.watchdog_enabled or STATE.idle_timeout_minutes <= 0:
                continue
            # 生图推理、队列排队、炼丹或环境准备/切换进行中绝不按空闲计时或误杀
            if (
                queue_busy
                or STATE.infer_job.get("active")
                or STATE.train_job.get("active")
                or STATE.mode in ("provisioning", "switching", "switching_back")
            ):
                STATE.last_activity_ts = time.time()
                continue
            idle_sec = time.time() - STATE.last_activity_ts
            limit_sec = STATE.idle_timeout_minutes * 60
        if idle_sec >= limit_sec:
            trigger_colab_unassign(f"空闲超过 {STATE.idle_timeout_minutes} 分钟")
            break


class DaemonHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _send_json(self, code: int, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self) -> None:
        if self.path.startswith("/status"):
            with STATE.lock:
                if (
                    STATE.infer_job.get("active")
                    or STATE.train_job.get("active")
                    or STATE.mode in ("provisioning", "switching", "switching_back")
                ):
                    STATE.last_activity_ts = time.time()
                idle_rem = max(0, int(STATE.idle_timeout_minutes * 60 - (time.time() - STATE.last_activity_ts)))
                payload = {
                    "ok": True,
                    "mode": STATE.mode,
                    "status_message": STATE.status_message,
                    "last_error": STATE.last_error,
                    "gpu": query_gpu_info(),
                    "assets": scan_drive_assets(),
                    "infer_job": dict(STATE.infer_job),
                    "train_job": STATE.train_job,
                    "watchdog": {
                        "enabled": STATE.watchdog_enabled,
                        "idle_timeout_minutes": STATE.idle_timeout_minutes,
                        "remaining_seconds": idle_rem,
                    },
                    "recent_logs": STATE.logs[-45:],
                }
            self._send_json(200, payload)
            return

        if self.path.startswith("/sample-image"):
            # 读取训练验证样图 Base64（< 16MB 轻量预览）
            from urllib.parse import parse_qs, urlparse
            qs = parse_qs(urlparse(self.path).query)
            img_path = (qs.get("path") or [""])[0]
            if not img_path or not os.path.isfile(img_path):
                self._send_json(404, {"ok": False, "error": "样图不存在"})
                return
            with open(img_path, "rb") as f:
                b64 = base64.b64encode(f.read()).decode("ascii")
            self._send_json(200, {"ok": True, "mime": "image/png", "data_b64": b64})
            return

        self._send_json(404, {"ok": False, "error": f"Unknown GET path: {self.path}"})

    def do_POST(self) -> None:
        STATE.touch()
        body = self._read_json()

        if self.path == "/touch":
            self._send_json(200, {"ok": True, "remaining_seconds": STATE.idle_timeout_minutes * 60})
            return

        if self.path == "/config":
            with STATE.lock:
                if isinstance(body.get("drive_roots"), list) and body["drive_roots"]:
                    STATE.drive_roots = [str(x) for x in body["drive_roots"] if str(x).strip()]
                    STATE.primary_drive_root = STATE.drive_roots[0]
                if "hf_endpoint" in body:
                    STATE.hf_endpoint = str(body["hf_endpoint"] or "")
                if "idle_timeout_minutes" in body:
                    STATE.idle_timeout_minutes = max(5, int(body["idle_timeout_minutes"]))
                if "watchdog_enabled" in body:
                    STATE.watchdog_enabled = bool(body["watchdog_enabled"])
            self._send_json(200, {"ok": True, "assets": scan_drive_assets()})
            return

        if self.path == "/mode/inference":
            variants = body.get("variants") or ["anima-aesthetic-v1.1.safetensors"]
            threading.Thread(target=switch_to_inference_worker, args=(variants,), daemon=True).start()
            self._send_json(200, {"ok": True, "message": "已开始切换到无头 ComfyUI 生图模式"})
            return

        if self.path == "/mode/training":
            threading.Thread(target=switch_to_training_worker, args=(body,), daemon=True).start()
            self._send_json(200, {"ok": True, "message": "已开始切换到 Anima LoRA 炼丹模式"})
            return

        if self.path == "/train/stop":
            terminate_process_tree(STATE.train_proc, "Anima 训练进程")
            with STATE.lock:
                STATE.train_job["active"] = False
                STATE.mode = "idle"
                STATE.status_message = "训练已手动停止"
            self._send_json(200, {"ok": True, "message": "已停止训练进程"})
            return

        if self.path == "/loras/reload":
            loras = sync_loras_to_comfy()
            self._send_json(200, {"ok": True, "local_loras": loras})
            return

        if self.path == "/purge-temp":
            # 无痕直下模式：物理删除 ComfyUI temp/output 中的指定临时出图，确保云端实例零残留
            filenames = body.get("filenames") or []
            removed: List[str] = []
            for raw_fn in filenames:
                safe_name = os.path.basename(str(raw_fn or "").strip())
                if not safe_name:
                    continue
                for sub in ("temp", "output"):
                    cand = os.path.join(COMFY_DIR, sub, safe_name)
                    if os.path.isfile(cand):
                        try:
                            os.remove(cand)
                            removed.append(f"{sub}/{safe_name}")
                        except Exception:
                            pass
            if removed:
                STATE.log(f"🧹 无痕直下：已抹除远端临时图像缓存 ({len(removed)} 个文件)")
            self._send_json(200, {"ok": True, "removed": removed})
            return

        self._send_json(404, {"ok": False, "error": f"Unknown POST path: {self.path}"})


def main() -> None:
    os.makedirs(WORK_ROOT, exist_ok=True)
    if _is_comfy_http_alive():
        with STATE.lock:
            STATE.mode = "ready_inference"
            STATE.status_message = f"Anima 生图引擎已就绪 (127.0.0.1:{COMFY_PORT})"
        STATE.touch()
    threading.Thread(target=watchdog_loop, daemon=True).start()
    threading.Thread(target=comfy_ws_progress_loop, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", DAEMON_PORT), DaemonHandler)
    STATE.log(f"🔥 Anima Forge 远端双态守护进程已启动: http://127.0.0.1:{DAEMON_PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()

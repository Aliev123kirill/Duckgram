"""Headless TgWsProxy runner for Duckgram.

Runs the MTProto -> WebSocket proxy without the tray, dialogs, first-run
window or update checker.  Duckgram owns the process and passes a JSON config
file; the only thing this program does is listen on the configured address and
write a log.

Usage:
    TgWsProxyHeadless.exe --config <path> [--log-file <path>]
                          [--parent-pid <pid>] [--status-file <path>]
"""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import json
import logging
import os
import signal
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Dict, Optional

from proxy import __version__, coerce_domain_list, parse_dc_ip_list, proxy_config
from proxy.tg_ws_proxy import _run
from utils.logging_setup import build_log_handler

log = logging.getLogger("tg-mtproto-proxy")

DEFAULT_CONFIG: Dict[str, Any] = {
    "host": "127.0.0.1",
    "port": 1443,
    "secret": "",
    "dc_ip": ["2:149.154.167.220", "4:149.154.167.220"],
    "verbose": False,
    "log_max_mb": 5,
    "buf_kb": 256,
    "pool_size": 4,
    "cfproxy": True,
    "h2": True,
    "cfproxy_user_domain_enabled": False,
    "cfproxy_user_domain": [],
    "cfproxy_worker_enabled": False,
    "cfproxy_worker_domain": [],
    "force_test_dc": False,
    "no_secure": False,
    "fake_tls_domain": "",
    "proxy_protocol": False,
}

_MUTEX_NAME = "Local\\DuckgramTgWsProxyHeadless"
_ERROR_ALREADY_EXISTS = 183
_STILL_ACTIVE = 259


def _acquire_mutex():
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.CreateMutexW.restype = ctypes.c_void_p
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        handle = kernel32.CreateMutexW(None, True, _MUTEX_NAME)
        if kernel32.GetLastError() == _ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(ctypes.c_void_p(handle))
            return None
        return handle
    except Exception:
        return None


def _release_mutex(handle) -> None:
    if not handle:
        return
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.ReleaseMutex(ctypes.c_void_p(handle))
        kernel32.CloseHandle(ctypes.c_void_p(handle))
    except Exception:
        pass


def _parent_alive(pid: int) -> bool:
    if not pid:
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_bool, ctypes.c_uint32]
        handle = kernel32.OpenProcess(0x1000, False, int(pid))
        if not handle:
            return False
        try:
            code = ctypes.c_uint32(0)
            if not kernel32.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code)):
                return True
            return code.value == _STILL_ACTIVE
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(handle))
    except Exception:
        return True


def _read_config(path: Path) -> Dict[str, Any]:
    data: Dict[str, Any] = {}
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            loaded = json.load(handle)
        if isinstance(loaded, dict):
            data = loaded
    except FileNotFoundError:
        log.warning("Config file %s does not exist; using defaults", path)
    except Exception as exc:
        log.warning("Cannot read config %s: %r", path, exc)
    cfg = dict(DEFAULT_CONFIG)
    cfg.update({key: value for key, value in data.items() if value is not None})
    return cfg


def _normalize_domain(value: Any) -> str:
    text = str(value or "").strip().lower()
    if not text:
        return ""
    if len(text) > 253 or text.startswith(".") or text.endswith("."):
        return ""
    labels = text.split(".")
    if len(labels) < 2:
        return ""
    for label in labels:
        if not label or len(label) > 63 or label[0] == "-" or label[-1] == "-":
            return ""
        if not all(ch.isalnum() or ch == "-" for ch in label):
            return ""
    if len(labels[-1]) < 2 or not any(ch.isalpha() for ch in labels[-1]):
        return ""
    return text


def _apply_config(cfg: Dict[str, Any]) -> bool:
    secret = str(cfg.get("secret") or "").strip().lower()
    if len(secret) != 32:
        log.error("Secret must be exactly 32 hex characters, got %d", len(secret))
        return False
    try:
        bytes.fromhex(secret)
    except ValueError:
        log.error("Secret is not valid hex")
        return False

    dc_ip = cfg.get("dc_ip") or DEFAULT_CONFIG["dc_ip"]
    if isinstance(dc_ip, str):
        dc_ip = [item.strip() for item in dc_ip.replace(";", "\n").replace(",", "\n").splitlines() if item.strip()]
    try:
        redirects = parse_dc_ip_list(list(dc_ip))
    except ValueError as exc:
        log.error("Bad dc_ip: %s", exc)
        return False

    host = str(cfg.get("host") or DEFAULT_CONFIG["host"]).strip() or "127.0.0.1"
    try:
        port = int(cfg.get("port") or DEFAULT_CONFIG["port"])
    except (TypeError, ValueError):
        port = int(DEFAULT_CONFIG["port"])
    if not 1 <= port <= 65535:
        log.error("Bad port: %r", cfg.get("port"))
        return False

    def as_bool(key: str) -> bool:
        return bool(cfg.get(key, DEFAULT_CONFIG[key]))

    def as_int(key: str) -> int:
        try:
            return int(cfg.get(key, DEFAULT_CONFIG[key]))
        except (TypeError, ValueError):
            return int(DEFAULT_CONFIG[key])

    fake_tls = str(cfg.get("fake_tls_domain") or "").strip()
    if fake_tls:
        normalized = _normalize_domain(fake_tls)
        if not normalized:
            log.warning("Ignoring invalid fake_tls_domain %r", fake_tls)
            fake_tls = ""
        else:
            fake_tls = normalized

    proxy_config.host = host
    proxy_config.port = port
    proxy_config.secret = secret
    proxy_config.dc_redirects = redirects
    proxy_config.buffer_size = max(4, as_int("buf_kb")) * 1024
    proxy_config.pool_size = max(0, as_int("pool_size"))
    proxy_config.fallback_cfproxy = as_bool("cfproxy")
    proxy_config.cfproxy_h2_media = as_bool("h2")
    user_domains = coerce_domain_list(cfg.get("cfproxy_user_domain") or [])
    worker_domains = coerce_domain_list(cfg.get("cfproxy_worker_domain") or [])
    proxy_config.cfproxy_user_domains = (
        user_domains if as_bool("cfproxy_user_domain_enabled") else []
    )
    proxy_config.cfproxy_worker_domains = (
        worker_domains if as_bool("cfproxy_worker_enabled") else []
    )
    proxy_config.force_test_dc = as_bool("force_test_dc")
    proxy_config.disable_secure = as_bool("no_secure")
    proxy_config.fake_tls_domain = fake_tls
    proxy_config.proxy_protocol = as_bool("proxy_protocol")
    return True


def _setup_logging(cfg: Dict[str, Any], log_file: Path) -> None:
    log_file.parent.mkdir(parents=True, exist_ok=True)
    level = logging.DEBUG if cfg.get("verbose") else logging.INFO
    root = logging.getLogger()
    root.setLevel(level)
    logging.getLogger("asyncio").setLevel(logging.WARNING)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)

    try:
        max_mb = float(cfg.get("log_max_mb") or 5)
    except (TypeError, ValueError):
        max_mb = 5.0
    handler = build_log_handler(str(log_file), log_max_mb=max_mb, backups=1)
    handler.setLevel(logging.DEBUG)
    root.addHandler(handler)

    stream = sys.stderr
    if stream is not None:
        try:
            console = logging.StreamHandler(stream)
            console.setLevel(level)
            console.setFormatter(logging.Formatter(
                "%(asctime)s  %(levelname)-5s  %(message)s", datefmt="%H:%M:%S"
            ))
            root.addHandler(console)
        except Exception:
            pass


def _write_status(path: Optional[Path], payload: Dict[str, Any]) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(path.suffix + ".tmp")
        temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, path)
    except Exception:
        pass


def _remove_file(path: Optional[Path]) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except Exception:
        pass


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Headless TgWsProxy for Duckgram")
    parser.add_argument("--config", required=True)
    parser.add_argument("--log-file", default="")
    parser.add_argument("--status-file", default="")
    parser.add_argument("--parent-pid", type=int, default=0)
    args = parser.parse_args(argv)

    config_path = Path(args.config).resolve()
    log_file = Path(args.log_file).resolve() if args.log_file else config_path.with_suffix(".log")
    status_file = Path(args.status_file).resolve() if args.status_file else None

    cfg = _read_config(config_path)
    _setup_logging(cfg, log_file)

    log.info("=" * 60)
    log.info("TgWsProxy headless %s (Duckgram)", __version__)
    log.info("Config: %s", config_path)
    log.info("Log:    %s", log_file)

    mutex = _acquire_mutex()
    if mutex is None:
        log.warning("Another headless TgWsProxy instance is already running")
        return 3

    try:
        if not _apply_config(cfg):
            _write_status(status_file, {"ok": False, "error": "invalid config", "pid": os.getpid()})
            return 2

        _write_status(status_file, {
            "ok": True,
            "pid": os.getpid(),
            "version": __version__,
            "host": proxy_config.host,
            "port": proxy_config.port,
            "started": int(time.time()),
        })

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        stop_event = asyncio.Event()

        def _stop() -> None:
            try:
                loop.call_soon_threadsafe(stop_event.set)
            except Exception:
                pass

        parent_pid = int(args.parent_pid or 0)
        if parent_pid:
            def _watch_parent() -> None:
                while True:
                    time.sleep(2.0)
                    if not _parent_alive(parent_pid):
                        log.warning("Parent process %d is gone; stopping", parent_pid)
                        _stop()
                        return

            threading.Thread(target=_watch_parent, daemon=True, name="parent-watch").start()

        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                signal.signal(sig, lambda *_: _stop())
            except Exception:
                pass

        try:
            loop.run_until_complete(_run(stop_event=stop_event))
        except OSError as exc:
            log.error("Proxy failed to start: %r", exc)
            log.error("%s", traceback.format_exc())
            _write_status(status_file, {"ok": False, "error": str(exc), "pid": os.getpid()})
            return 1
        except Exception as exc:
            log.error("Proxy crashed: %r", exc)
            log.error("%s", traceback.format_exc())
            _write_status(status_file, {"ok": False, "error": str(exc), "pid": os.getpid()})
            return 1
        finally:
            pending = [task for task in asyncio.all_tasks(loop) if not task.done()]
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.close()
        log.info("TgWsProxy headless stopped")
        return 0
    finally:
        _remove_file(status_file)
        _release_mutex(mutex)


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Drive the installed Hermes gateway, preserving its native session. See examples/hermes/README.md."""
import argparse
import asyncio
import contextlib
import io
import json
import math
import os
from pathlib import Path
import stat
import sys
import uuid


def ensure(condition, code):
    if not condition:
        raise RuntimeError(code)


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":")), flush=True)


def slash(item):
    cmd = item["command"].strip()
    verb, _, raw = cmd.lstrip("/").partition(" ")
    ensure(verb in {"gemux", "gemux-resume", "gemux-archive", "gemux-answer",
                    "gemux-takeover", "gemux-finish", "gemux-status"}, "UNSUPPORTED_COMMAND")
    if "spec" in item:
        ensure(verb == "gemux" and isinstance(item["spec"], dict), "INVALID_SPEC")
        mode, _, prompt = raw.partition(" ")
        if mode not in {"--readonly", "--patch", "--exec"}:
            mode, prompt = "", raw
        spec = json.dumps(item["spec"], ensure_ascii=False, separators=(",", ":"))
        raw = (mode + " --spec " + spec + " -- " + prompt).strip()
    return (verb + " --json " + raw).strip()


def propose(info, sid, cwd, question):
    """Use the original session's model as a planner with no tools. All effects go via the plugin."""
    from hermes_cli.runtime_provider import resolve_runtime_provider
    from persistence_assembly import open_persistence, profile_scope
    from run_agent import AIAgent

    ensure(isinstance(question, str) and question.strip(), "EMPTY_PROMPT")
    model, provider = info.get("model"), info.get("provider")
    ensure(model and provider, "MODEL_NOT_CONFIGURED")
    store = open_persistence(profile_scope())
    try:
        row = store.sessions.get(sid)
        ensure(row and row.model == model and Path(row.cwd).resolve() == cwd, "SESSION_CHANGED")
        runtime = resolve_runtime_provider(requested=provider, target_model=model)
        fields = {k: runtime[k] for k in ("base_url", "api_key", "api_mode", "provider") if runtime.get(k)}
        agent = AIAgent(**fields, model=model, session_id=sid, cwd=str(cwd), platform="cli",
                        persistence=store, enabled_toolsets=[], quiet_mode=True,
                        skip_context_files=True, skip_memory=True, skip_background_review=True,
                        checkpoints_enabled=False, max_iterations=2)
        ensure(agent.session_id == sid and not agent.tools, "UNSAFE_MODEL_TOOLS")
        history = [m.as_openai_message() for m in store.messages.read_conversation(sid)]
        result = agent.run_conversation(user_message=question, conversation_history=history)
        ensure(result.get("final_response") and not result.get("failed") and not result.get("interrupted"),
               "MODEL_FAILED")
        body = result["final_response"]
        ensure(any(r.role == "assistant" and r.content == body for r in store.messages.read_transcript(sid)),
               "MODEL_RECEIPT_UNCONFIRMED")
        return {"session_id": sid, "status": "generated", "body": body, "result": body,
                "model": model, "source": "hermes", "tools": 0}
    finally:
        store.close()


async def serve(args):
    from hermes_cli.gateway_client import connect_gateway

    path = args.session_file.absolute()
    cwd = args.cwd.resolve(strict=True)
    ensure(cwd.is_dir() and not path.resolve().is_relative_to(cwd), "INVALID_ROOT")
    ensure(not os.environ.get("HERMES_TUI_GATEWAY_URL"), "LOCAL_GATEWAY_ONLY")
    async with connect_gateway() as gw:
        if path.exists():
            state = path.lstat()
            ensure(stat.S_ISREG(state.st_mode) and state.st_uid == os.getuid() and
                   not state.st_mode & 0o077 and state.st_nlink == 1, "PRIVATE_SESSION_FILE_REQUIRED")
            saved = json.loads(path.read_text())
            ensure(saved["cwd"] == str(cwd), "WRONG_CWD")
            ss = await gw.rpc("session.resume", session_id=saved["session_id"])
            ensure(saved["session_id"] == ss["stored_session_id"], "WRONG_SESSION")
        else:
            ss = await gw.rpc("session.create", source="cli", cwd=str(cwd), request_id=uuid.uuid4().hex)
            with path.open("x") as out:
                json.dump({"session_id": ss["stored_session_id"], "cwd": str(cwd)}, out)
        sid = ss["stored_session_id"]
        ensure(Path(ss["info"]["cwd"]).resolve() == cwd, "WRONG_CWD")
        catalog = await gw.rpc("commands.catalog", session_id=sid)
        ensure("gemux" in catalog.get("plugin_commands", {}), "HERMES_PLUGIN_NOT_LOADED")
        while line := await asyncio.to_thread(sys.stdin.readline):
            try:
                item = json.loads(line)
                if "generate" in item:
                    ensure("command" not in item, "AMBIGUOUS_OPERATION")
                    with contextlib.redirect_stdout(io.StringIO()):
                        result = await asyncio.to_thread(propose, ss["info"], sid, cwd, item["generate"])
                else:
                    reply = await gw.rpc("slash.exec", session_id=sid, command=slash(item), _timeout=math.inf)
                    ensure(reply.get("type") == "exec", "NOT_PLUGIN_REPLY")
                    result = json.loads(reply["output"])
                    ensure(result.get("session_id", sid) == sid, "WRONG_SESSION")
                emit(dict(result, session_id=sid))
            except Exception as exc:
                emit(failure(exc, sid))


def failure(exc, sid=None):
    code = str(exc)
    if not (0 < len(code) <= 55 and code.replace("_", "").isalpha() and code.isupper()):
        code = type(exc).__name__
    return {"status": "failed", "session_id": sid, "error": {"code": code}}


if __name__ == "__main__":
    os.umask(0o077)
    # The distribution's venv forwarder may exec its managed Python on the
    # first model import. Do that before accepting a command or opening a session.
    import hermes_cli
    sys.path.insert(0, str(Path(hermes_cli.__file__).resolve().parent.parent))
    import hermes_bootstrap  # noqa: F401

    parser = argparse.ArgumentParser()
    parser.add_argument("--cwd", type=Path, required=True)
    parser.add_argument("--session-file", type=Path, required=True)
    try:
        asyncio.run(serve(parser.parse_args()))
    except Exception as exc:
        emit(failure(exc))
        raise SystemExit(1)

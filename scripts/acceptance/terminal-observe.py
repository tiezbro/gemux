"""Read render evidence for one gemux delegation. No keystrokes or acknowledgements.

Use a dedicated tmux pane for each conversation. Supply a unique non-secret
marker from the original prompt when possible. Counts apply to the current
viewport and retained scrollback only, not to discarded frames or human sight.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import time


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refusal("INVALID_ARGUMENTS")


def flags(argv):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--db", type=Path, default=Path.home()/".local/state/gemux/gemux.sqlite")
    parser.add_argument("--socket", required=True)
    parser.add_argument("--pane", required=True, help="tmux pane ID (%%N), or session:window.pane")
    parser.add_argument("--host", required=True, choices=("omp", "hermes"))
    parser.add_argument("--delegation", required=True)
    session = parser.add_mutually_exclusive_group(required=True)
    session.add_argument("--session")
    session.add_argument("--session-sha256")
    parser.add_argument("--workspace")
    parser.add_argument("--cwd", type=Path)
    parser.add_argument("--marker", help="unique marker in the task prompt, before the reply")
    parser.add_argument("--conflict", action="store_true", help="observe a refusal, never a delivery")
    opt = parser.parse_args(argv)
    require(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}", opt.socket), "INVALID_SOCKET")
    require(re.fullmatch(r"%[0-9]+|[A-Za-z0-9_-]+:[A-Za-z0-9_-]+\.[0-9]+", opt.pane), "INVALID_PANE")
    require(opt.session or re.fullmatch("[0-9a-f]{64}", opt.session_sha256 or ""), "INVALID_SESSION")
    require(opt.marker is None or (opt.marker.strip() and "\n" not in opt.marker), "INVALID_MARKER")
    return opt


def receipt(opt):
    # mode=ro includes the live WAL. immutable=1 could miss the just-committed receipt.
    uri = opt.db.resolve(strict=True).as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=3)
    try:
        row = db.execute("SELECT binding_id,status,data FROM delegations WHERE delegation_id=?",
                         (opt.delegation,)).fetchone()
    finally:
        db.close()
    require(row, "NO_DELEGATION")
    binding, status, record = row
    data = json.loads(record)
    require(data["agent"] == opt.host, "WRONG_AGENT")
    session = data["session"]
    require(sha(session) == (opt.session_sha256 or sha(opt.session)), "WRONG_SESSION")
    require(opt.workspace is None or data["workspace"] == opt.workspace, "WRONG_WORKSPACE")
    request = data["request"]
    require(request.get("delegation_id", opt.delegation) == opt.delegation, "WRONG_DELEGATION")
    prompt = request.get("prompt") or ""
    require(not opt.marker or opt.marker in prompt, "PROMPT_MARKER_MISSING")
    delivery = data.get("delivery")
    if opt.conflict:
        require(status in ("waiting", "cancelled") and delivery is None
                and (data.get("handoff") or {}).get("conflicts"), "NO_RECORDED_CONFLICT")
        body = "HANDOFF_CONFLICT"
    else:
        require(status == "completed" and isinstance(delivery, dict), "NOT_DELIVERED")
        require(delivery.get("host_received") is True, "NOT_RECEIVED")
        body = delivery["body"]
        require(isinstance(body, str) and body.strip() and len(body.encode()) == delivery["bytes"]
                and sha(body) == delivery["sha256"], "DAMAGED_RECEIPT")
    require(body not in prompt, "PROMPT_ECHO_AMBIGUOUS")
    return body, dict(host=opt.host, sessionSha256=sha(session), bindingSha256=sha(binding),
                      delegationSha256=sha(opt.delegation), workspaceSha256=sha(data["workspace"]),
                      kind="conflict" if opt.conflict else "delivery", status=status,
                      bodySha256=sha(body), bodyBytes=len(body.encode()),
                      ledgerDisplayed=bool(delivery and delivery.get("displayed")))


def tmux(opt, command, target, *args):
    # The only two callers are display-message -p and capture-pane -p.
    binary = "/usr/bin/tmux" if Path("/usr/bin/tmux").is_file() else "/opt/homebrew/bin/tmux"
    raw = subprocess.check_output([binary, "-L", opt.socket, command, "-p",
                                   "-t", target, *args], stderr=subprocess.DEVNULL, timeout=5)
    return raw.decode("utf-8").removesuffix("\n")


def identify(opt, target):
    names = ("pane_id", "pane_pid", "pane_dead", "pane_height", "pane_width", "session_id",
             "window_id", "history_size", "history_limit", "alternate_on", "session_created",
             "pane_current_path")
    fmt = "\t".join("#{" + key + "}" for key in names)
    parts = tmux(opt, "display-message", target, fmt).split("\t")
    require(len(parts) == len(names), "INVALID_PANE_INFO")
    values = dict(zip(names, parts))
    require(values["pane_dead"] == "0" and re.fullmatch(r"%[0-9]+", values["pane_id"]), "PANE_NOT_LIVE")
    require(not target.startswith("%") or target == values["pane_id"], "PANE_CHANGED")
    if opt.cwd:
        require(opt.cwd.resolve(strict=True) == Path(values["pane_current_path"]).resolve(strict=True),
                "WRONG_PANE_CWD")
    return values


def capture(opt):
    target = opt.pane if opt.pane.startswith("%") else "=" + opt.pane
    before = identify(opt, target)
    pane = before["pane_id"]
    # -J joins physical soft wraps only. Tmux strips terminal styling unless -e is used.
    retained = tmux(opt, "capture-pane", pane, "-J", "-S", "-", "-E", "-")
    screen = tmux(opt, "capture-pane", pane, "-J")
    after = identify(opt, target)
    require(before == after, "PANE_CHANGED")
    return before, screen, retained


def matches(text, body, host, conflict=False):
    rows = text.split("\n")
    lines = body.replace("\r\n", "\n").split("\n")
    require(len(lines) <= 4096, "TOO_MANY_LINES")
    # Permit indent and fixed UI box rails. Never fold runs of spaces, punctuation
    # or Markdown in the receipt. A fragment of a longer line is not a match.
    edge = r"[│┃▏┆┊╎╏┋]"
    left = r" {0,32}(?:" + edge + r" {0,8})?"
    right = r" *(?:" + edge + r" *)?"
    if conflict:
        patterns = [re.compile(r"(?<![A-Za-z0-9_])HANDOFF_CONFLICT(?![A-Za-z0-9_])")]
    else:
        # Hermes renders short slash output as a system message, with a single
        # middle-dot gutter on the first row. Do not remove dots in the body.
        patterns = [
            re.compile(r"^" + left + (r"(?:· )?" if host == "hermes" and i == 0 else "")
                       + re.escape(line) + right + r"$")
            for i, line in enumerate(lines)
        ]
    return [(i + 1, i + len(lines)) for i in range(len(rows) - len(lines) + 1)
            if all(expr.search(rows[i+j]) for j, expr in enumerate(patterns))]


def observe(opt):
    body, evidence = receipt(opt)
    meta, screen, retained = capture(opt)
    require(receipt(opt) == (body, evidence), "RECEIPT_CHANGED")
    on_page = matches(screen, body, opt.host, opt.conflict)
    in_buffer = matches(retained, body, opt.host, opt.conflict)
    marker = opt.marker
    marker_ok = bool(marker and in_buffer and
                     marker in "\n".join(retained.split("\n")[:in_buffer[0][0]-1]))
    evidence.update(capturedAtMs=time.time_ns()//1_000_000,
                    paneSha256=sha("|".join(meta[k] for k in
                        ("session_id", "session_created", "window_id", "pane_id", "pane_pid"))),
                    screenSha256=sha(screen), bufferSha256=sha(retained),
                    visible=len(on_page), retained=len(in_buffer),
                    lines=on_page[0] if len(on_page) == 1 else None,
                    lineBasis="1-based logical screen rows after terminal soft-wrap joins",
                    markerBeforeResult=marker_ok if marker else None, cwdVerified=bool(opt.cwd),
                    alternateScreen=meta["alternate_on"] == "1",
                    historyAtLimit=int(meta["history_size"]) >= int(meta["history_limit"]))
    if not on_page:
        reason = "NOT_VISIBLE"
    elif len(on_page) != 1 or len(in_buffer) != 1:
        reason = "NOT_UNIQUE"
    elif marker and not marker_ok:
        reason = "PANE_MARKER_MISSING"
    else:
        reason = "CONFLICT_VISIBLE" if opt.conflict else "RECEIPT_VISIBLE"
    evidence.update(ok=reason in ("RECEIPT_VISIBLE", "CONFLICT_VISIBLE"), reason=reason)
    return evidence


def main(argv=None):
    try:
        result = observe(flags(argv))
        code = 0 if result["ok"] else 1
    except Refusal as error:
        result, code = {"ok": False, "reason": str(error)}, 2
    except (OSError, ValueError, TypeError, AttributeError, KeyError, sqlite3.Error, subprocess.SubprocessError):
        result, code = {"ok": False, "reason": "READ_FAILED"}, 2
    print(json.dumps(result, separators=(",", ":")))
    return code


if __name__ == "__main__":
    raise SystemExit(main())

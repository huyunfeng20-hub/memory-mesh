#!/usr/bin/env python3
"""M03X SMS bridge: poll device inbox, whitelist -> codex exec, others -> email only.
Stdlib only. Portable Surface/Kylin. Config: sms_bridge.json beside this file.
"""
import hashlib, json, os, re, sqlite3, subprocess, sys, time, urllib.request, urllib.error
from datetime import datetime, timezone
from pathlib import Path

BASE = Path(__file__).resolve().parent
CFG = json.loads((BASE / "sms_bridge.json").read_text()) if (BASE / "sms_bridge.json").exists() else {}
WHITELIST = {re.sub(r"\D", "", x)[-11:] for x in CFG.get("whitelist", [])}
GATEWAYS = CFG.get("gateways", ["192.168.1.1", "192.168.88.1"])
POLL = int(CFG.get("poll_secs", 20))
CODEX = CFG.get("codex_bin", os.path.expanduser("~/.local/bin/codex"))
CODEX_TIMEOUT = int(CFG.get("codex_timeout_secs", 900))
MAIL_URL = CFG.get("mail_url", "")
MAIL_TOKEN = CFG.get("mail_token", "")
MAIL_TO = CFG.get("mail_to", "")
HUB_URL = CFG.get("hub_url", "")
HUB_TOKEN = CFG.get("hub_token", "")
HUB_DEVICE = CFG.get("hub_device_id", "")
WORKDIR = Path(CFG.get("workdir", str(BASE / "work"))).expanduser()
STATE = BASE / "state.db"
LOG = BASE / "bridge.log"
ARCHIVE = BASE / "archive"
ARCHIVE.mkdir(exist_ok=True); WORKDIR.mkdir(parents=True, exist_ok=True)

def log(msg):
    line = f"{datetime.now().isoformat(timespec='seconds')} {msg}"
    print(line, flush=True)
    with open(LOG, "a") as f: f.write(line + "\n")

def db():
    c = sqlite3.connect(STATE)
    c.execute("CREATE TABLE IF NOT EXISTS seen(hash TEXT PRIMARY KEY, frm TEXT, ts TEXT, action TEXT)")
    c.execute("CREATE TABLE IF NOT EXISTS hub_acked(hash TEXT PRIMARY KEY, ts TEXT)")
    return c

def normalize(num):
    d = re.sub(r"\D", "", str(num or ""))
    return d[-11:] if len(d) >= 11 else d

def uni_decode(s):
    s = str(s or "")
    if len(s) >= 4 and len(s) % 4 == 0 and re.fullmatch(r"[0-9a-fA-F]+", s):
        try: return "".join(chr(int(s[i:i+4], 16)) for i in range(0, len(s), 4))
        except Exception: return s
    return s

def parse_from(raw):
    s = uni_decode(raw)
    # device format: ";186..." or "name;186..."
    if ";" in s: s = s.split(";")[-1]
    return s.strip().strip(",")

def fetch_inbox(gw):
    out = []
    for flag in ("GET_RCV_SMS_LOCAL", "GET_SIM_SMS"):
        for page in range(1, 6):
            body = json.dumps({"message_flag": flag, "page_number": str(page), "data_per_page": "20"}).encode()
            req = urllib.request.Request(
                f"http://{gw}/xml_action.cgi?method=post&module=duster&file=json_message_set",
                data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=8) as r:
                data = json.loads(r.read().decode("utf-8", "replace") or "{}")
            lst = data.get("message_list") or []
            for m in lst:
                out.append({"from": parse_from(m.get("from")), "body": uni_decode(m.get("subject")),
                            "received": str(m.get("received", "")), "index": str(m.get("index", "")),
                            "source": flag})
            if len(lst) < 20: break
    return out

def find_gateway():
    for gw in GATEWAYS:
        try:
            fetch_inbox(gw); return gw
        except Exception:
            continue
    return None

def send_mail(subject, text):
    if not MAIL_URL:
        q = BASE / "mail_queue"; q.mkdir(exist_ok=True)
        (q / f"{int(time.time()*1000)}.json").write_text(json.dumps(
            {"to": MAIL_TO, "subject": subject, "text": text}, ensure_ascii=False))
        log(f"mail queued (no mail_url): {subject}")
        return False
    body = json.dumps({"to": MAIL_TO, "subject": subject, "text": text}).encode()
    req = urllib.request.Request(MAIL_URL, data=body, headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {MAIL_TOKEN}", "User-Agent": "Mozilla/5.0 sms-bridge/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            ok = r.status < 300
            log(f"mail sent={ok} status={r.status}: {subject}")
            return ok
    except Exception as e:
        log(f"mail FAILED {e}: {subject}")
        q = BASE / "mail_queue"; q.mkdir(exist_ok=True)
        (q / f"{int(time.time()*1000)}.json").write_text(json.dumps(
            {"to": MAIL_TO, "subject": subject, "text": text}, ensure_ascii=False))
        return False

def run_codex(instruction):
    prompt = ("你收到一条来自机主的短信指令（经M03X短信桥接转发）。请直接执行并简要汇报结果。\n"
              f"指令内容：{instruction}")
    cmd = [CODEX, "exec", "--skip-git-repo-check", prompt]
    log(f"codex exec start len={len(instruction)}")
    try:
        p = subprocess.run(cmd, cwd=str(WORKDIR), capture_output=True, text=True, timeout=CODEX_TIMEOUT)
        out = (p.stdout or "") + ("\n[stderr]\n" + p.stderr if p.stderr else "")
        log(f"codex exec done rc={p.returncode} out_len={len(out)}")
        return p.returncode, out[-8000:]
    except subprocess.TimeoutExpired as e:
        log("codex exec TIMEOUT")
        return -1, f"执行超时（{CODEX_TIMEOUT}s）\n{(e.stdout or b'').decode('utf-8','replace')[-4000:]}"
    except Exception as e:
        log(f"codex exec ERROR {e}")
        return -2, str(e)

def msg_hash(msg):
    return hashlib.sha256(
        f"{normalize(msg['from'])}|{msg.get('received','')}|{msg['body']}".encode()
    ).hexdigest()

def hub_ingest(msg, conn):
    """One-way push to hub D1 (sms_messages). Retries every poll until acked;
    device inbox retention is the queue. Logs hash/status only, never body."""
    if not HUB_URL or not HUB_TOKEN:
        return
    h = msg_hash(msg)
    if conn.execute("SELECT 1 FROM hub_acked WHERE hash=?", (h,)).fetchone():
        return
    payload = json.dumps({
        "device_id": HUB_DEVICE or "bridge",
        "from": msg["from"],
        "body": msg["body"],
        "received_at": msg.get("received", ""),
        "idempotency_key": h,
    }).encode()
    req = urllib.request.Request(HUB_URL, data=payload, headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {HUB_TOKEN}",
        "User-Agent": "Mozilla/5.0 sms-bridge/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            ok = r.status < 300
            r.read()
        if ok:
            conn.execute("INSERT OR IGNORE INTO hub_acked VALUES (?,?)",
                         (h, datetime.now(timezone.utc).isoformat()))
            conn.commit()
            log(f"hub ingest ack hash={h[:8]}")
        else:
            log(f"hub ingest HTTP {r.status} hash={h[:8]} (will retry)")
    except Exception as e:
        log(f"hub ingest FAILED {type(e).__name__} hash={h[:8]} (will retry)")

def handle(msg, conn, force=False):
    frm, body, recv = msg["from"], msg["body"], msg.get("received", "")
    h = msg_hash(msg)
    if not force and conn.execute("SELECT 1 FROM seen WHERE hash=?", (h,)).fetchone():
        return "duplicate"
    is_white = normalize(frm) in WHITELIST and len(normalize(frm)) == 11
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    rec = {"from": frm, "body": body, "received": recv, "hash": h,
           "whitelist": is_white, "handled_at": datetime.now(timezone.utc).isoformat()}
    if is_white:
        rc, out = run_codex(body)
        rec.update(action="codex", rc=rc, result=out)
        send_mail(f"[短信指令已执行] {body[:40]}",
                  f"来自白名单号码的短信指令已交 codex 执行。\n\n指令：{body}\n收到时间：{recv}\n退出码：{rc}\n\n结果：\n{out}")
        action = "codex"
    else:
        rec.update(action="forward_only")
        send_mail(f"[短信转发] {frm} {body[:40]}",
                  f"收到一条非白名单短信，仅转发不执行。\n\n发件人：{frm}\n时间：{recv}\n内容：{body}")
        action = "forward_only"
    (ARCHIVE / f"{stamp}-{h[:8]}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=1))
    conn.execute("INSERT OR IGNORE INTO seen VALUES (?,?,?,?)", (h, frm, recv, action))
    conn.commit()
    log(f"handled action={action} from={normalize(frm)[-4:]} hash={h[:8]}")
    return action

def ensure_cnmi_store():
    """CNMI mt=2 routes SMS-DELIVER straight to TE (+CMT) without storing;
    on this M03X that loses messages (inbox stays 0). Force mt=1 (store+notify).
    Original factory value AT+CNMI=0,2,0,1,0; rollback is that command."""
    port = CFG.get("at_port", "/dev/ttyACM1")
    try:
        import select, termios
        fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            a = termios.tcgetattr(fd); a[0] = 0; a[1] = 0; a[3] = 0
            a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
            a[6][termios.VMIN] = 0; a[6][termios.VTIME] = 0
            termios.tcsetattr(fd, termios.TCSANOW, a)
            def at(cmd):
                while True:
                    r, _, _ = select.select([fd], [], [], 0.1)
                    if not r: break
                    try:
                        if not os.read(fd, 4096): break
                    except BlockingIOError: break
                os.write(fd, (cmd + "\r").encode()); buf = b""; end = time.time() + 3
                while time.time() < end:
                    r, _, _ = select.select([fd], [], [], 0.2)
                    if r:
                        try: chunk = os.read(fd, 4096)
                        except BlockingIOError: chunk = b""
                        if chunk:
                            buf += chunk
                            if b"OK" in buf or b"ERROR" in buf: break
                return buf.decode("utf-8", "replace")
            m = re.search(r"\+CNMI:\s*(\d+),(\d+),(\d+),(\d+),(\d+)", at("AT+CNMI?"))
            if m and m.group(2) != "1":
                log(f"CNMI mt={m.group(2)} -> forcing store mode AT+CNMI=0,1,0,1,0")
                at("AT+CNMI=0,1,0,1,0")
                log(f"CNMI now {at('AT+CNMI?').strip()!r}")
        finally:
            os.close(fd)
    except Exception as e:
        log(f"CNMI ensure skipped: {e}")

def main():
    if "--inject" in sys.argv:
        i = sys.argv.index("--inject")
        msg = {"from": sys.argv[i+1], "body": sys.argv[i+2], "received": "inject-" + datetime.now().isoformat()}
        print(handle(msg, db(), force=True)); return
    if "--once" in sys.argv:
        gw = find_gateway()
        print("gateway", gw)
        if gw:
            conn = db()
            for m in fetch_inbox(gw):
                print(handle(m, conn))
                hub_ingest(m, conn)
        return
    log(f"bridge start whitelist={len(WHITELIST)} gateways={GATEWAYS} poll={POLL}s")
    ensure_cnmi_store()
    conn = db(); gw = None; tick = 0
    while True:
        tick += 1
        if tick % 15 == 0:
            ensure_cnmi_store()
        try:
            if not gw:
                gw = find_gateway()
                if gw: log(f"M03X found at {gw}")
            if gw:
                for m in fetch_inbox(gw):
                    handle(m, conn)
                    hub_ingest(m, conn)
            else:
                log("M03X not found, waiting (plug into this machine to activate)")
        except Exception as e:
            log(f"poll error {e}"); gw = None
        time.sleep(POLL)

if __name__ == "__main__":
    main()

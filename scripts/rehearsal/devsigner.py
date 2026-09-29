#!/usr/bin/env python3
"""PREVIEW-ONLY signer for web/dev/mock-adena.js.

Receives the /vm.m_call messages the site would hand to Adena and submits
them with the rehearsal chain's throwaway keys, one gnokey call per message
(not atomic like a real multi-message transaction, which is fine for
exercising the site). Listens on 127.0.0.1 only; nginx exposes /devsign to
the box itself and nobody else. Never run against a real chain.

  REHEARSAL_DIR=<rehearsal dir> devsigner.py
"""
import http.server, json, os, re, subprocess

R = os.environ["REHEARSAL_DIR"]
GK = os.environ.get("DELOAN_GNOKEY", "gnokey")
RPC = os.environ.get("REHEARSAL_RPC", "tcp://127.0.0.1:26857")


def keys():
    out = subprocess.run([GK, "list", "-home", f"{R}/keys"], capture_output=True, text=True).stdout
    return {a: n for n, a in re.findall(r"^\d+\. (\S+) \(local\) - addr: (g1[a-z0-9]+)", out, re.M)}


class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name = keys().get(req["address"])
        if not name:
            return self.reply({"status": "failure", "message": "no rehearsal key for that address"})
        last = ""
        for m in req["messages"]:
            v = m["value"]
            args = [x for a in (v.get("args") or []) for x in ("-args", str(a))]
            send = ["-send", v["send"]] if v.get("send") else []
            cmd = [GK, "maketx", "call", "-pkgpath", v["pkg_path"], "-func", v["func"], *args, *send,
                   "-gas-fee", "10000000ugnot", "-gas-wanted", "3000000000", "-broadcast",
                   "-chainid", "dev", "-remote", RPC, "-home", f"{R}/keys", "-insecure-password-stdin", name]
            out = subprocess.run(cmd, input="\n", capture_output=True, text=True)
            text = out.stdout + out.stderr
            if "OK!" not in text:
                d = re.search(r"Data: ([^\n]+)", text)
                return self.reply({"status": "failure", "message": d.group(1) if d else text[-300:],
                                   "data": {"deliverTx": {"log": text[-2000:]}}})
            last = (re.search(r"TX HASH:\s+(\S+)", text) or [None, ""])[1]
        self.reply({"status": "success", "data": {"hash": last}})

    def reply(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", 8895), H).serve_forever()

"""Deloan alert delivery, shared by the pool watcher and the server health check.

Channels come from the environment (systemd reads /etc/deloan/notify.env):

  TG_BOT_TOKEN, TG_CHAT_ID     Telegram bot and the chat it posts to
  SMTP_HOST, SMTP_PORT,        mail server; with SMTP_USER it logs in over
  SMTP_USER, SMTP_PASS,        STARTTLS, without it (local Postfix on
  SMTP_TO, SMTP_CC, SMTP_FROM  127.0.0.1:25) it hands the mail over directly

Every configured channel is tried; one failing never blocks another. With no
channel at all the alert goes to stderr, so it still lands in the journal.
Secrets are never printed: errors report only the exception type.
"""
import html, os, smtplib, sys, urllib.parse, urllib.request
from email.message import EmailMessage

LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


def send(title, lines, sender="Deloan alerts"):
    text_plain = title + "\n\n" + "\n".join(lines)
    if os.environ.get("DRY_RUN") == "1":
        print("--- ALERT ---\n" + text_plain)
        return
    tok, chat = os.environ.get("TG_BOT_TOKEN"), os.environ.get("TG_CHAT_ID")
    host, user = os.environ.get("SMTP_HOST"), os.environ.get("SMTP_USER")
    to = (os.environ.get("SMTP_TO") or "").strip()
    local = host in LOCAL_HOSTS and not user
    mail_ok = bool(host and to and (user or local))
    if not (tok and chat) and not mail_ok:
        print("ALERT (no channel configured; see /etc/deloan/notify.env)\n" + text_plain, file=sys.stderr)
        return
    if tok and chat:
        body = "<b>" + html.escape(title) + "</b>\n\n" + "\n".join(html.escape(l) for l in lines)
        data = urllib.parse.urlencode({"chat_id": chat, "text": body, "parse_mode": "HTML",
                                       "disable_web_page_preview": "true"}).encode()
        try:
            urllib.request.urlopen(f"https://api.telegram.org/bot{tok}/sendMessage", data, timeout=15)
        except Exception as e:
            print(f"telegram send failed: {type(e).__name__}", file=sys.stderr)
    if mail_ok:
        m = EmailMessage()
        m["Subject"] = title
        m["From"] = f"{sender} <{os.environ.get('SMTP_FROM') or user or 'alerts@deloan.xyz'}>"
        m["To"] = to
        cc = (os.environ.get("SMTP_CC") or "").strip()
        if cc:
            m["Cc"] = cc
        m.set_content(text_plain)
        rcpt = [a.strip() for a in (to + ("," + cc if cc else "")).split(",") if a.strip()]
        try:
            if local:
                smtp = smtplib.SMTP(host, int(os.environ.get("SMTP_PORT") or 25), timeout=25)
            else:
                smtp = smtplib.SMTP(host, int(os.environ.get("SMTP_PORT") or 587), timeout=25)
                smtp.starttls()
                smtp.login(user, os.environ.get("SMTP_PASS", ""))
            smtp.send_message(m, to_addrs=rcpt)
            smtp.quit()
        except Exception as e:
            print(f"email send failed: {type(e).__name__}", file=sys.stderr)

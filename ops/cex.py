"""GNOT/USD from the two exchanges that list GNOT: Kraken and KuCoin.

Read-only public tickers, no keys, no account. Used by depthwatch.py as an
outside view of GNOT: the markets price GNOT in GNS, and GNS trades nowhere
but GnoSwap, so these prices cannot check the GNOT/GNS ratio itself. They
can tell when GNOT is moving hard in the wider market, and when the two
exchanges disagree. KuCoin quotes against USDT, taken as 1 USD.
"""
import json, urllib.request

SOURCES = {
    "kraken": ("https://api.kraken.com/0/public/Ticker?pair=GNOTUSD",
               lambda d: float(d["result"]["GNOTUSD"]["c"][0])),
    "kucoin": ("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=GNOT-USDT",
               lambda d: float(d["data"]["price"])),
}


def prices(timeout=10):
    """{"kraken": 0.0577, "kucoin": 0.0578}; a source that fails is left out."""
    out = {}
    for name, (url, pick) in SOURCES.items():
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "deloan-watch"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                p = pick(json.load(r))
            if p > 0:
                out[name] = p
        except Exception:  # noqa: BLE001 (one exchange down is not an outage)
            pass
    return out


def median(ps):
    v = sorted(ps.values())
    if not v:
        return None
    n = len(v)
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2

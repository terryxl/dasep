import http.cookiejar, json, sys, urllib.request

base = "http://127.0.0.1:19387"
token = "hqPvxpxu_J0EDUlhLoyfCRLQ0AVPPMIRa1vsUnjU6XQ"
cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

# 1) token exchange -> cookie
try:
    opener.open(base + "/?token=" + token, timeout=10).read()
    auth = "auth=ok cookies=%d" % len(cj)
except Exception as e:
    auth = "auth=ERR %s" % e

# 2) page
try:
    body = opener.open(base + "/", timeout=10).read().decode("utf-8")
    page = "page=200 baseHref=%s newAsset=%s" % ("<base href=\"./\">" in body, "index-KZhCQR05.js" in body)
except Exception as e:
    page = "page=ERR %s" % e

def rpc(method, payload):
    req = urllib.request.Request(base + "/api/" + method, data=json.dumps({
        "type": "client-request", "rpcId": "py-" + method.replace("/", "-"), "method": method, "payload": payload,
    }).encode(), headers={"Content-Type": "application/json"}, method="POST")
    try:
        resp = opener.open(req, timeout=15)
        text = resp.read().decode("utf-8")
        return resp.status, text
    except Exception as e:
        return "ERR", str(e)

st, catalog = rpc("session/modelCatalog", {"args": {}})
st2, created = rpc("session/create", {"args": {"request": {}}})
sid = ""
try:
    sid = json.loads(created)["result"]["value"]["sessionId"]
except Exception:
    pass
sel_body = {"args": {"request": {"sessionId": sid, "provider": "deepseek-official", "model": "deepseek-v4-pro", "reasoningEffort": "high"}}}
st3, selected = rpc("session/selectModel", sel_body) if sid else ("SKIP", "")

lines = [
    auth,
    page,
    "modelCatalog status=%s ok=%s hasFlash=%s" % (st, '"ok":true' in catalog, "DeepSeek-V41-Flash" in catalog),
    "create status=%s sid=%s" % (st2, sid),
    "selectModel status=%s ok=%s" % (st3, '"ok":true' in selected),
]
print("\n".join(lines))
sys.exit(0)

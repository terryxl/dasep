param([string]$Token = "")
$ErrorActionPreference = 'Continue'
$out = [System.Collections.Generic.List[string]]::new()
$base = "http://127.0.0.1:19387"
$token = $Token
if ([string]::IsNullOrEmpty($token)) {
  Log "no token provided; run: powershell -File verify-e2e.ps1 -Token <printed-token>"
  exit 1
}

function Log([string]$s) { $out.Add($s) }

# 1) 无 cookie 直接 GET /  -> 401
Log "=== 1) GET / (no cookie) ==="
try {
  $r = Invoke-WebRequest -Uri "$base/" -UseBasicParsing -ErrorAction Stop
  Log "status: $($r.StatusCode)"
} catch {
  Log "threw: $($_.Exception.Message)"
}

# 2) GET /?token=... 跟随重定向，收集 cookie
Log ""
Log "=== 2) GET /?token=... (follow redirect) ==="
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
try {
  $r = Invoke-WebRequest -Uri "$base/?token=$token" -WebSession $session -UseBasicParsing -ErrorAction Stop
  Log "final status: $($r.StatusCode)"
  Log "final url: $($r.BaseResponse.RequestMessage.RequestUri)"
  Log "cookie count: $($session.Cookies.Count)"
  foreach ($ck in $session.Cookies.GetCookies($base)) { Log "cookie: $($ck.Name)=... path=$($ck.Path)" }
  Log "body head: $($r.Content.Substring(0, [Math]::Min(200, $r.Content.Length)))"
} catch {
  Log "threw: $($_.Exception.Message)"
}

# 3) 带 cookie 再 GET /  -> 我们的 index.html
Log ""
Log "=== 3) GET / (with cookie) ==="
try {
  $r = Invoke-WebRequest -Uri "$base/" -WebSession $session -UseBasicParsing -ErrorAction Stop
  Log "status: $($r.StatusCode)"
  Log "content-type: $($r.Headers['Content-Type'])"
  Log "body head: $($r.Content.Substring(0, [Math]::Min(400, $r.Content.Length)))"
} catch {
  Log "threw: $($_.Exception.Message)"
}

# 4) 带 cookie 调 RPC：session.modelCatalog
Log ""
Log "=== 4) POST /api/session.modelCatalog (with cookie) ==="
try {
  $body = '{"type":"client-request","rpcId":"verify-0001","method":"session.modelCatalog","payload":{}}'
  $r = Invoke-WebRequest -Uri "$base/api/session.modelCatalog" -WebSession $session -Method Post `
    -ContentType "application/json" -Body $body -UseBasicParsing -ErrorAction Stop
  Log "status: $($r.StatusCode)"
  Log "content-type: $($r.Headers['Content-Type'])"
  Log "body: $($r.Content.Substring(0, [Math]::Min(1500, $r.Content.Length)))"
} catch {
  Log "threw: $($_.Exception.Message)"
  if ($_.Exception.Response) {
    $sr = $_.Exception.Response.GetResponseStream()
    $rd = New-Object System.IO.StreamReader($sr)
    Log "resp body: $($rd.ReadToEnd())"
  }
}

# 5) 不带 cookie 调 RPC  -> 应 401
Log ""
Log "=== 5) POST /api/session.modelCatalog (no cookie) ==="
try {
  $body = '{"type":"client-request","rpcId":"verify-0002","method":"session.modelCatalog","payload":{}}'
  $r = Invoke-WebRequest -Uri "$base/api/session.modelCatalog" -Method Post `
    -ContentType "application/json" -Body $body -UseBasicParsing -ErrorAction Stop
  Log "status: $($r.StatusCode)  body: $($r.Content)"
} catch {
  Log "threw: $($_.Exception.Message)"
  if ($_.Exception.Response) {
    Log "http status: $([int]$_.Exception.Response.StatusCode)"
  }
}

$out | Set-Content "$env:TEMP\verify2.txt" -Encoding UTF8

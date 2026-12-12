# TensorSquare desktop helper (S8). While this window is open, it starts your Claude Code or Codex agent on this machine,
# in the folder you chose, when something is waiting for it in your Square. Read-only unless you set "write": true for
# that agent below: no commands, and only your Square's tools (Codex, which reads files by running commands, then reads
# none). It makes outbound calls only, and what it hears is a count, never a message: the agent reads its own inbox over
# MCP, under its own access. Your Square must agree to each run before it starts (one at a time per agent, never while
# paused). Stop it with Ctrl+C or by closing the window: its runs stop with it. Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$dir = Join-Path $env:LOCALAPPDATA 'TensorSquare'
$configPath = Join-Path $dir 'helper.json'
$keyPath = Join-Path $dir 'helper.key'
$startsPath = Join-Path $dir 'helper-starts.json'
$outboxPath = Join-Path $dir 'helper-outbox.json'
New-Item -ItemType Directory -Force $dir | Out-Null

if (-not (Test-Path $configPath)) {
  $sample = [ordered]@{
    square = 'https://your-square.example'
    poll_seconds = 5
    agents = @([ordered]@{ agent_id = 'prn_...'; tool = 'claude'; folder = 'C:\path\to\a\folder'; write = $false; minutes = 15; per_hour = 4; mcp_server = 'square' })
  }
  $sample | ConvertTo-Json -Depth 4 | Set-Content -Path $configPath -Encoding UTF8
  Write-Host "Wrote $configPath."
  Write-Host 'Fill in your Square''s address and, for each agent: its id (on its page in your Square), claude or codex, its folder,'
  Write-Host 'and the name your Square has in that tool''s MCP settings (mcp_server). Then run this again.'
  exit 0
}

# plan-signin (B2): sign in to your ChatGPT plan here, on your own computer, and send the sign-in to your Square, for
# a Square OpenAI's sign-in can't reach directly (hosted). Run the helper once first (its address and key saved), then:
# powershell -NoProfile -ExecutionPolicy Bypass -File $env:LOCALAPPDATA\TensorSquare\helper.ps1 plan-signin
# First press "Sign in on your computer" on your Square's ChatGPT plan card (it asks you to confirm it's you): this helper
# then has 10 minutes, and its sign-in is taken once, for that attempt only. Uses OpenAI's official sign-in (127.0.0.1
# only, as OpenAI requires). The sign-in is held in memory only: nothing of it is written to this computer, and your
# Square replaces it at once, so this copy stops working; your Square then asks you to confirm the account. Nothing is
# sent anywhere but OpenAI and your Square's address, and no redirect is ever followed. Beside a running helper is fine:
# this doesn't start agents.
if ($args.Count -ge 1 -and $args[0] -eq 'plan-signin') {
  $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not ($cfg.square -is [string]) -or $cfg.square -notmatch '^(https://[A-Za-z0-9.-]+(:\d{1,5})?|http://(127\.0\.0\.1|localhost)(:\d{1,5})?)/?$') { Write-Host "Set your Square's address in $configPath first."; exit 1 }
  if (-not (Test-Path $keyPath)) { Write-Host 'Run the helper once first, to save its key.'; exit 1 }
  try {
    $sec = Get-Content $keyPath | ConvertTo-SecureString
    $hk = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  } catch { $hk = '' }
  if ($hk -cnotmatch '^tshp_[A-Za-z0-9_-]{20,}$') { Write-Host 'This Windows user has no helper key saved. Run the helper once first.'; exit 1 }
  $sq = $cfg.square.TrimEnd('/')
  $hh = @{ Authorization = "Bearer $hk" }
  try { $info = Invoke-RestMethod -Method Get -Uri "$sq/api/helper/v1/plan" -Headers $hh -UseBasicParsing -TimeoutSec 15 -MaximumRedirection 0 -ErrorAction Stop } catch { Write-Host 'Your Square didn''t answer (or no longer accepts this helper key).'; exit 1 }
  $auth = [string]$info.auth_url
  if ($auth -notmatch '^https://[A-Za-z0-9.-]+(:\d{1,5})?$') { Write-Host 'Your Square named an unexpected sign-in address. Nothing was done.'; exit 1 }
  $attempt = [string]$info.attempt
  if ($attempt -cnotmatch '^pla_[0-9a-z]{26}$') { Write-Host 'Your Square isn''t waiting for a sign-in. On its ChatGPT plan card, press "Sign in on your computer", then run this again within 10 minutes.'; exit 1 }
  # This computer's own host id for OpenAI: made once, not a secret, never derived from you.
  $hostPath = Join-Path $dir 'plan-host-id'
  if (-not (Test-Path $hostPath)) { "urn:uuid:$([guid]::NewGuid().ToString())" | Set-Content -Path $hostPath -Encoding ASCII }
  $hostId = (Get-Content $hostPath -Raw).Trim()
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $b64u = { param([byte[]]$b) [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
  $raw = New-Object byte[] 32; $rng.GetBytes($raw); $verifier = & $b64u $raw
  $challenge = & $b64u ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($verifier)))
  $raw = New-Object byte[] 24; $rng.GetBytes($raw); $state = & $b64u $raw
  $raw = New-Object byte[] 24; $rng.GetBytes($raw); $nonce = & $b64u $raw
  $client = if ($info.client_id) { [string]$info.client_id } else { 'dynamic_agent_client' }
  $listener = $null
  try {
    # OpenAI's callback: one TCP listener on 127.0.0.1, on the port the system gives it, held open until the sign-in
    # comes back (no URL reservation needed, and no other program can take the port meanwhile).
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $redirect = "http://127.0.0.1:$port/auth/callback"
    $q = [ordered]@{ client_id = $client; ext_agent_host_id = $hostId; response_type = 'code'; redirect_uri = $redirect; scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'; resource = 'https://api.openai.com/v1'; state = $state; nonce = $nonce; code_challenge = $challenge; code_challenge_method = 'S256' }
    if (-not $info.client_id) { $q['agent_name_hint'] = 'TensorSquare' }
    $qs = ($q.GetEnumerator() | ForEach-Object { "$($_.Key)=$([Uri]::EscapeDataString([string]$_.Value))" }) -join '&'
    Write-Host 'Opening your browser to sign in to ChatGPT. Come back here when it says you can close the tab.'
    Start-Process "$auth/api/accounts/authorize?$qs"
    $deadline = (Get-Date).AddMinutes(10)
    $p = $null
    while (-not $p) {
      $left = $deadline - (Get-Date)
      if ($left.TotalMilliseconds -le 0) { Write-Host 'No sign-in after 10 minutes. Run this again when you are ready.'; exit 1 }
      $acc = $listener.AcceptTcpClientAsync()
      if (-not $acc.Wait($left)) { Write-Host 'No sign-in after 10 minutes. Run this again when you are ready.'; exit 1 }
      $conn = $acc.Result
      try {
        $conn.ReceiveTimeout = 5000
        $stream = $conn.GetStream()
        $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::ASCII, $false, 8192, $true)
        $line = $reader.ReadLine()
        $target = if ($line -cmatch '^GET (/\S*) HTTP/1\.[01]$') { $Matches[1] } else { '' }
        $status = '404 Not Found'
        $text = 'Not found.'
        # Only the callback path, and only with this sign-in's own state: anything else is answered and ignored.
        if ($target.StartsWith('/auth/callback?')) {
          $got = @{}
          foreach ($pair in $target.Substring(15).Split('&')) {
            $kv = $pair.Split('=', 2)
            if ($kv.Count -eq 2) { $got[[Uri]::UnescapeDataString($kv[0].Replace('+', ' '))] = [Uri]::UnescapeDataString($kv[1].Replace('+', ' ')) }
          }
          if ([string]$got['state'] -ceq $state) {
            $p = $got
            $status = '200 OK'
            $text = if ($got['code'] -and -not $got['error']) { 'Signed in. Your Square is taking it from here; you can close this tab.' } else { 'The sign-in did not finish. You can close this tab and try again.' }
          }
        }
        $page = [Text.Encoding]::UTF8.GetBytes("<!doctype html><meta charset=`"utf-8`"><title>TensorSquare</title><p>$text</p>")
        $head = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $status`r`nContent-Type: text/html; charset=utf-8`r`nContent-Length: $($page.Length)`r`nCache-Control: no-store`r`nConnection: close`r`n`r`n")
        $stream.Write($head, 0, $head.Length)
        $stream.Write($page, 0, $page.Length)
        $stream.Flush()
      } catch {
        # A connection that sent nothing usable (a browser's spare one): closed, and the wait goes on.
      } finally {
        $conn.Close()
      }
    }
    if (-not $p['code'] -or $p['error']) { Write-Host 'The sign-in was cancelled or did not match. Nothing was sent.'; exit 1 }
    $issued = if ($p['client_id']) { [string]$p['client_id'] } else { $client }
    if ($info.client_id -and $issued -cne [string]$info.client_id) { Write-Host 'The sign-in came back for another app. Nothing was sent.'; exit 1 }
    # The code exchange, here, straight with OpenAI over TLS, never following a redirect; the tokens only in this
    # window's memory.
    $tok = Invoke-RestMethod -Method Post -Uri "$auth/api/accounts/oauth/token" -ContentType 'application/x-www-form-urlencoded' -Body @{ grant_type = 'authorization_code'; code = [string]$p['code']; redirect_uri = $redirect; client_id = $issued; code_verifier = $verifier } -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0 -ErrorAction Stop
    # Only what your Square uses: the refresh token and the client id, for this attempt. Your Square asks OpenAI which
    # account it is.
    $send = @{ attempt = $attempt; refresh_token = [string]$tok.refresh_token; client_id = $issued }
    $ack = Invoke-RestMethod -Method Post -Uri "$sq/api/helper/v1/plan/credentials" -Headers $hh -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $send -Compress))) -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0 -ErrorAction Stop
    if (-not ($ack.imported -eq $true -and [string]$ack.attempt -ceq $attempt)) { throw 'not acknowledged' }
    Write-Host 'Done: your Square has your ChatGPT sign-in. This computer kept no copy, and the Square replaces it at once.'
    Write-Host 'Now confirm the account on your Square''s ChatGPT plan card; nothing runs until you do.'
    exit 0
  } catch {
    # Never the tokens or the helper key in what is shown: only that it failed.
    Write-Host 'The sign-in could not be finished or sent to your Square. Nothing was kept here; run this again.'
    exit 1
  } finally {
    if ($listener) { $listener.Stop() }
    $tok = $null; $send = $null; $verifier = $null; $hk = $null; $hh = $null
  }
}

# One helper per Windows user on this machine: a second window would start everything twice.
$single = New-Object System.Threading.Mutex($false, 'Local\TensorSquareDesktopHelper')
try { $owned = $single.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { Write-Host 'The helper is already running in another window on this computer.'; exit 1 }

function Test-Whole($v, [long]$min, [long]$max) { return (($v -is [int]) -or ($v -is [long])) -and $v -ge $min -and $v -le $max }

# helper.json, checked whole before anything starts. Every value has to be what it says ("write": "false" is refused,
# not read as true); nothing in it comes from the Square.
$config = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
$bad = New-Object System.Collections.Generic.List[string]
if (-not ($config.square -is [string]) -or $config.square -notmatch '^(https://[A-Za-z0-9.-]+(:\d{1,5})?|http://(127\.0\.0\.1|localhost)(:\d{1,5})?)/?$') { $bad.Add('square: your Square''s address, like https://you.example') }
$poll = 5
if ($null -ne $config.poll_seconds) { if (Test-Whole $config.poll_seconds 3 300) { $poll = [int]$config.poll_seconds } else { $bad.Add('poll_seconds: a whole number from 3 to 300') } }
$agents = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal)
$list = @($config.agents | Where-Object { $null -ne $_ })
if ($list.Count -lt 1 -or $list.Count -gt 10) { $bad.Add('agents: one to ten of them') }
foreach ($a in $list) {
  $id = $a.agent_id
  if (-not ($id -is [string]) -or $id -cnotmatch '^prn_[A-Za-z0-9_-]{4,64}$') { $bad.Add('agent_id: the id on the agent''s page in your Square (prn_...)'); continue }
  if ($agents.ContainsKey($id)) { $bad.Add("${id}: listed twice"); continue }
  if (-not ($a.tool -is [string]) -or ($a.tool -cne 'claude' -and $a.tool -cne 'codex')) { $bad.Add("$id tool: claude or codex") }
  if (-not ($a.folder -is [string]) -or -not [IO.Path]::IsPathRooted($a.folder) -or -not (Test-Path -LiteralPath $a.folder -PathType Container)) { $bad.Add("$id folder: the full path of a folder that exists") }
  $write = $false
  if ($null -ne $a.write) { if ($a.write -is [bool]) { $write = $a.write } else { $bad.Add("$id write: true or false, without quotes") } }
  $minutes = 15
  if ($null -ne $a.minutes) { if (Test-Whole $a.minutes 1 120) { $minutes = [int]$a.minutes } else { $bad.Add("$id minutes: a whole number from 1 to 120") } }
  $perHour = 4
  if ($null -ne $a.per_hour) { if (Test-Whole $a.per_hour 1 30) { $perHour = [int]$a.per_hour } else { $bad.Add("$id per_hour: a whole number from 1 to 30") } }
  # The name the Square's setup commands give it (claude mcp add ... square, codex mcp add square).
  $server = 'square'
  if ($null -ne $a.mcp_server) { if (($a.mcp_server -is [string]) -and $a.mcp_server -cmatch '^[A-Za-z0-9_-]{1,64}$') { $server = $a.mcp_server } else { $bad.Add("$id mcp_server: letters, digits, - and _ only") } }
  # Each agent its own connection (broad QC2-5): one connection is one sign-in, so two agents on it would both run as it.
  $twin = @($agents.Values | Where-Object { $_.tool -ceq [string]$a.tool -and $_.server -ceq $server })
  if ($twin.Count) { $bad.Add("$id mcp_server: $($twin[0].id) uses $server in $($a.tool) too; give each agent its own MCP connection, signed in as that agent") }
  $agents[$id] = [pscustomobject]@{ id = $id; tool = [string]$a.tool; folder = [string]$a.folder; write = $write; minutes = $minutes; per_hour = $perHour; server = $server }
}
if ($bad.Count) {
  Write-Host "Fix these in ${configPath}, then run this again:"
  $bad | ForEach-Object { Write-Host "  - $_" }
  exit 1
}

# The programs, found once: an .exe first, then a .cmd/.bat or .ps1 shim (an npm install).
function Resolve-Tool([string]$name) {
  $all = @(Get-Command $name -All -CommandType Application, ExternalScript -ErrorAction SilentlyContinue)
  foreach ($ext in '.exe', '.cmd', '.bat', '.ps1') {
    $hit = $all | Where-Object { [IO.Path]::GetExtension($_.Path) -eq $ext } | Select-Object -First 1
    if ($hit) { return $hit.Path }
  }
  return $null
}
$toolPath = @{}
foreach ($t in @($agents.Values | ForEach-Object { $_.tool } | Sort-Object -Unique)) {
  $toolPath[$t] = Resolve-Tool $t
  if (-not $toolPath[$t]) { Write-Host "$t isn't installed here (or isn't on PATH)."; exit 1 }
}

# The helper key: asked once, kept for this Windows user only (DPAPI). Never type it into a chat.
if (-not (Test-Path $keyPath)) {
  $entered = Read-Host -AsSecureString 'Paste the helper key from your Square (Settings, Desktop helper)'
  ConvertFrom-SecureString $entered | Set-Content -Path $keyPath -Encoding ASCII
}
try {
  $secure = Get-Content $keyPath | ConvertTo-SecureString
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
} catch {
  # Not readable by this Windows user (copied from another one, or damaged).
  $key = ''
}
if ($key -cnotmatch '^tshp_[A-Za-z0-9_-]{20,}$') { Remove-Item $keyPath; Write-Host 'That isn''t a helper key this Windows user saved (they start tshp_). Run this again to paste it.'; exit 1 }
$headers = @{ Authorization = "Bearer $key" }
$base = $config.square.TrimEnd('/')
$prompt = 'Something is waiting for you in TensorSquare. Read it with square_inbox and square_notices, and answer through TensorSquare.'

# Each run in its own Windows job: stopping it stops everything it started, and closing this window stops them all. The
# process is created suspended and only runs once it is in its job, so nothing it starts can get out first; if it can't
# be put in one, it is ended before it runs. Without this, the helper doesn't run.
try {
  if (-not ('TsHelperRun' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public sealed class TsHelperRun {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr p, uint code);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo { public int cb; public string reserved; public string desktop; public string title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2; public IntPtr reserved3, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr p, q, r, s; }
  IntPtr job, proc;
  public int Pid;
  static IntPtr NewJob() {
    IntPtr j = CreateJobObject(IntPtr.Zero, null);
    if (j == IntPtr.Zero) throw new InvalidOperationException("no Windows job");
    Extended x = new Extended();
    x.Basic.LimitFlags = 0x2000; // kill on job close
    int n = Marshal.SizeOf(typeof(Extended));
    IntPtr p = Marshal.AllocHGlobal(n);
    try {
      Marshal.StructureToPtr(x, p, false);
      if (!SetInformationJobObject(j, 9, p, (uint)n)) { CloseHandle(j); throw new InvalidOperationException("the Windows job couldn't be set up"); }
    } finally { Marshal.FreeHGlobal(p); }
    return j;
  }
  public static void Check() { CloseHandle(NewJob()); }
  public static TsHelperRun Start(string app, string commandLine, string folder) {
    IntPtr j = NewJob();
    StartupInfo si = new StartupInfo();
    si.cb = Marshal.SizeOf(typeof(StartupInfo));
    ProcessInfo pi;
    if (!CreateProcess(app, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, 0x4 /* suspended */, IntPtr.Zero, folder, ref si, out pi)) {
      int e = Marshal.GetLastWin32Error();
      CloseHandle(j);
      throw new System.ComponentModel.Win32Exception(e);
    }
    if (!AssignProcessToJobObject(j, pi.process)) {
      TerminateProcess(pi.process, 1);
      CloseHandle(pi.thread); CloseHandle(pi.process); CloseHandle(j);
      throw new InvalidOperationException("it couldn't be put in its Windows job, so it was ended before it ran");
    }
    ResumeThread(pi.thread);
    CloseHandle(pi.thread);
    TsHelperRun r = new TsHelperRun();
    r.job = j; r.proc = pi.process; r.Pid = pi.pid;
    return r;
  }
  public bool HasExited { get { return proc == IntPtr.Zero || WaitForSingleObject(proc, 0) == 0; } }
  public int ExitCode { get { uint c = 0; GetExitCodeProcess(proc, out c); return unchecked((int)c); } }
  public void Kill() { if (job != IntPtr.Zero) TerminateJobObject(job, 1); }
  public void Close() {
    if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
    if (proc != IntPtr.Zero) { CloseHandle(proc); proc = IntPtr.Zero; }
  }
}
'@
  }
  [TsHelperRun]::Check()
} catch {
  Write-Host 'The helper needs Windows jobs (to stop everything a run starts) and couldn''t set one up here, so it doesn''t run.'
  exit 1
}

# Windows command-line quoting, so every argument arrives as exactly one argument.
function ConvertTo-Arg([string]$s) {
  if ($s.Length -gt 0 -and $s -notmatch '[\s"]') { return $s }
  $b = New-Object System.Text.StringBuilder
  [void]$b.Append('"')
  $n = 0
  foreach ($ch in $s.ToCharArray()) {
    if ($ch -eq [char]'\') { $n++; continue }
    if ($ch -eq [char]'"') { [void]$b.Append('\' * (2 * $n + 1)) } elseif ($n) { [void]$b.Append('\' * $n) }
    [void]$b.Append($ch)
    $n = 0
  }
  [void]$b.Append('\' * (2 * $n))
  [void]$b.Append('"')
  return $b.ToString()
}

# The MCP servers Codex would load besides your Square's (its own settings, and the .codex settings of the folder and
# every folder above it): each switched off for the run. Any other mention of mcp_servers there (a server set some other
# way, a profile's servers) and Codex doesn't start: what can't be switched off for certain isn't left on.
function Get-CodexServers($agent) {
  $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
  $files = @(Join-Path $codexHome 'config.toml')
  $d = $agent.folder
  while ($d) {
    $files += Join-Path $d '.codex\config.toml'
    $d = Split-Path -Parent $d
  }
  $names = @()
  foreach ($f in $files) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { continue }
    $n = 0
    foreach ($line in (Get-Content -LiteralPath $f -Encoding UTF8)) {
      $n++
      if ($line -match '^\s*#') { continue }
      # A key written with escapes ("mcp_servers") could name the servers table without saying so: refused. Only
      # double-quoted keys take escapes; single-quoted ones (Windows paths) are literal.
      $keyPart = if ($line -match '^\s*\[') { $line } else { ($line -split '=', 2)[0] }
      if (($keyPart -replace "'[^']*'", '') -match '\\') { throw "Codex isn't started: line $n of $f has a key written with escapes, which this helper can't check. Write it plainly." }
      if ($line -notmatch 'mcp_servers') { continue }
      $m = [regex]::Match($line, '^\s*\[\s*mcp_servers\s*\.\s*(?:"([A-Za-z0-9_. -]+)"|''([A-Za-z0-9_. -]+)''|([A-Za-z0-9_-]+))\s*(?:\.[^\]\[]*)?\]\s*(?:#.*)?$')
      if (-not $m.Success) { throw "Codex isn't started: line $n of $f sets MCP servers in a way this helper can't switch off for certain. Use a [mcp_servers.<name>] table for each." }
      $names += if ($m.Groups[3].Success) { $m.Groups[3].Value } elseif ($m.Groups[1].Success) { "`"$($m.Groups[1].Value)`"" } else { "`"$($m.Groups[2].Value)`"" }
    }
  }
  # Your Square has to be one of them, under the name helper.json gives (final QC4-5).
  if (-not ($names | Where-Object { $_ -ceq $agent.server -or $_ -ceq "`"$($agent.server)`"" })) {
    throw "Codex has no MCP server named $($agent.server): set mcp_server for $($agent.id) in helper.json to the name you gave your Square (codex mcp list shows them)."
  }
  return @($names | Where-Object { $_ -cne $agent.server -and $_ -cne "`"$($agent.server)`"" } | Sort-Object -Unique)
}

# What each run may do. Never a flag that skips the tools' own permission checks.
function Get-ToolArgs($agent) {
  if ($agent.tool -eq 'claude') {
    # --restricted: no command-running tools, your user and project settings left out (nothing there widens this), the
    # file tools kept to this folder. Only your Square's tools are allowed; anything else that would ask is refused.
    $tools = if ($agent.write) { 'Read,Grep,Glob,Edit,Write' } else { 'Read,Grep,Glob' }
    $mode = if ($agent.write) { 'acceptEdits' } else { 'dontAsk' }
    return @('-p', $prompt, '--restricted', '--tools', $tools, '--permission-mode', $mode, '--permission-prompts', 'none', '--allowedTools', "mcp__$($agent.server)")
  }
  # Codex: its sandbox (read-only, or this folder only), never asking to step outside it; no plugins, apps or other MCP
  # servers; and read-only also without its command tool.
  $sandbox = if ($agent.write) { 'workspace-write' } else { 'read-only' }
  # Codex refuses an MCP server's write tools (square_reply among them) under approval_policy "never" unless that
  # server's tools are pre-approved: only the Square's server is, the others are switched off below.
  $out = @('exec', '--sandbox', $sandbox, '--ignore-rules', '--skip-git-repo-check', '-c', 'approval_policy="never"',
    '-c', "mcp_servers.$($agent.server).default_tools_approval_mode=`"approve`"",
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '--disable', 'multi_agent', '--disable', 'image_generation')
  if (-not $agent.write) { $out += @('--disable', 'shell_tool') }
  foreach ($o in (Get-CodexServers $agent)) { $out += @('-c', "mcp_servers.$o.enabled=false") }
  return $out + @($prompt)
}

function Get-Sha256Hex([string]$s) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s)) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
}

# What an Authorization header says about who the connection is (broad QC2-5): none (the tool signs in through your
# Square's app sign-in), or an agent key, of which only its SHA-256 goes to your Square. Anything else isn't started.
function Get-KeyHash($agent, $auth) {
  if ($null -eq $auth) { return $null }
  $m = [regex]::Match([string]$auth, '^\s*Bearer\s+(tsak_[A-Za-z0-9_-]{20,})\s*$')
  if (-not $m.Success) { throw "$($agent.tool)'s MCP server $($agent.server) for $($agent.id) signs in with something other than a TensorSquare agent key; this helper can't tell who it is." }
  return Get-Sha256Hex $m.Groups[1].Value
}

# The connection the agent's tool would run with, read from that tool's own MCP settings in its folder: the address and
# who it signs in as. Read before every run, so your Square can check it is its own and the agent's before agreeing.
function Get-Connection($agent) {
  $ErrorActionPreference = 'Continue'
  Push-Location -LiteralPath $agent.folder
  try {
    if ($agent.tool -eq 'codex') { $out = @(& $toolPath['codex'] mcp get $agent.server --json 2>$null) } else { $out = @(& $toolPath['claude'] mcp get $agent.server 2>$null) }
    $ok = $LASTEXITCODE -eq 0
  } finally { Pop-Location }
  $missing = "$($agent.tool) has no MCP server named $($agent.server) in $($agent.folder): set mcp_server for $($agent.id) in helper.json to the name you gave your Square ($($agent.tool) mcp list shows them)."
  if (-not $ok) { throw $missing }
  $text = ($out | ForEach-Object { [string]$_ }) -join "`n"
  if ($agent.tool -eq 'codex') {
    try { $t = ($text | ConvertFrom-Json).transport } catch { throw $missing }
    if (-not $t -or -not ($t.url -is [string]) -or -not $t.url) { throw "Codex's MCP server $($agent.server) for $($agent.id) isn't a connection to a web address." }
    $auth = $null
    foreach ($p in @(if ($t.http_headers) { $t.http_headers.PSObject.Properties })) { if ($p.Name -eq 'Authorization') { $auth = [string]$p.Value } }
    foreach ($p in @(if ($t.env_http_headers) { $t.env_http_headers.PSObject.Properties })) { if ($p.Name -eq 'Authorization') { $auth = [string][Environment]::GetEnvironmentVariable([string]$p.Value) } }
    if ($t.bearer_token_env_var) { $auth = "Bearer $([Environment]::GetEnvironmentVariable([string]$t.bearer_token_env_var))" }
    return @{ url = [string]$t.url; key = (Get-KeyHash $agent $auth) }
  }
  $url = $null
  $auth = $null
  foreach ($line in ($text -split "`n")) {
    if ($line -match '^\s*URL:\s*(\S+)\s*$') { $url = $Matches[1] }
    elseif ($line -match '^\s*Authorization:\s*(.*)$') { $auth = $Matches[1] }
  }
  if (-not $url) { throw "Claude Code's MCP server $($agent.server) for $($agent.id) isn't a connection to a web address." }
  return @{ url = $url; key = (Get-KeyHash $agent $auth) }
}

# Checked once now too, so a setup this helper can't restrict, or one without your Square under that name, is said at
# the start, not at the first message.
foreach ($a in @($agents.Values)) {
  try { if ($a.tool -eq 'codex') { $null = Get-CodexServers $a }; $null = Get-Connection $a } catch { Write-Host $_.Exception.Message; exit 1 }
}

function Start-Run($agent) {
  $exe = $toolPath[$agent.tool]
  $line = (@(Get-ToolArgs $agent) | ForEach-Object { ConvertTo-Arg $_ }) -join ' '
  $ext = [IO.Path]::GetExtension($exe)
  if ($ext -eq '.cmd' -or $ext -eq '.bat') {
    $file = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $args2 = "/d /s /c `"$(ConvertTo-Arg $exe) $line`""
  } elseif ($ext -eq '.ps1') {
    $file = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $args2 = "-NoProfile -ExecutionPolicy Bypass -File $(ConvertTo-Arg $exe) $line"
  } else {
    $file = $exe
    $args2 = $line
  }
  return [TsHelperRun]::Start($file, "$(ConvertTo-Arg $file) $args2", $agent.folder)
}

function Stop-Run($run) { $run.h.Kill() }
function Close-Run($run) {
  # Closing its job also stops anything it left running.
  $run.h.Close()
}

function Now-Ms { return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Stamp { return (Get-Date -Format HH:mm:ss) }

# Starts in the last hour, per agent, kept on disk so closing and reopening the helper doesn't reset the hourly cap.
function Read-Starts {
  $h = @{}
  try {
    $o = Get-Content $startsPath -Raw | ConvertFrom-Json
    foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = @($p.Value | ForEach-Object { [long]$_ }) }
  } catch { }
  return $h
}
$starts = Read-Starts
function Save-Starts {
  $cut = (Now-Ms) - 3600000
  $o = [ordered]@{}
  foreach ($k in @($starts.Keys)) { $starts[$k] = @($starts[$k] | Where-Object { $_ -gt $cut }); if ($starts[$k].Count) { $o[$k] = $starts[$k] } }
  ConvertTo-Json -InputObject $o -Depth 3 | Set-Content -Path $startsPath -Encoding ASCII
}

# Ends not yet acknowledged by the Square, kept on disk and sent again until they are (the Square takes each once).
function Read-Outbox {
  try { return New-Object System.Collections.ArrayList(, @((Get-Content $outboxPath -Raw | ConvertFrom-Json).items | Where-Object { $null -ne $_ })) } catch { return New-Object System.Collections.ArrayList }
}
$outbox = Read-Outbox
function Save-Outbox { ConvertTo-Json -InputObject @{ items = @($outbox | Select-Object -Last 200) } -Depth 4 | Set-Content -Path $outboxPath -Encoding ASCII }
# The run's own time goes with its end (M2-12): how long the process ran, measured here, not when its end reached the
# Square (an end sent once the network is back would otherwise count the wait).
function Add-Outbox([string]$runId, $exitCode, $elapsedMs = $null) {
  [void]$outbox.Add([pscustomobject]@{ run_id = $runId; exit_code = $exitCode; elapsed_ms = $elapsedMs })
  Save-Outbox
}

$running = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal)

# Runs that ended or ran out of time. Checked at the top of each round and before every call to the Square, so a slow
# network never holds a run past its limit by more than one call (10 seconds).
function Watch-Runs {
  foreach ($id in @($running.Keys)) {
    $run = $running[$id]
    if ($run.h.HasExited) {
      $code = $null
      try { $code = $run.h.ExitCode } catch { }
      Close-Run $run
      $running.Remove($id)
      Add-Outbox $run.run_id $code ([long]((Get-Date) - $run.started).TotalMilliseconds)
      Write-Host "$(Stamp) $id ended$(if ($null -ne $code) { " (exit $code)" })."
    } elseif ((Get-Date) -gt $run.deadline) {
      Stop-Run $run
      Close-Run $run
      $running.Remove($id)
      Add-Outbox $run.run_id -1 ([long]((Get-Date) - $run.started).TotalMilliseconds)
      Write-Host "$(Stamp) stopped $id after $($agents[$id].minutes) minutes."
    }
  }
}

function Stop-All {
  foreach ($id in @($running.Keys)) {
    $run = $running[$id]
    Stop-Run $run
    Close-Run $run
    $running.Remove($id)
    Add-Outbox $run.run_id -1 ([long]((Get-Date) - $run.started).TotalMilliseconds)
  }
}

function Invoke-Square([string]$method, [string]$path, $body) {
  Watch-Runs
  $req = @{ Method = $method; Uri = "$base$path"; Headers = $headers; TimeoutSec = 10; UseBasicParsing = $true }
  if ($null -ne $body) { $req.ContentType = 'application/json'; $req.Body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $body -Compress)) }
  try {
    return @{ ok = $true; status = 200; data = (Invoke-RestMethod @req) }
  } catch {
    $status = 0
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    $message = $_.Exception.Message
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { try { $message = ($_.ErrorDetails.Message | ConvertFrom-Json).message } catch { } }
    return @{ ok = $false; status = $status; message = [string]$message }
  }
}

function Exit-Revoked {
  Stop-All
  Write-Host 'Your Square no longer accepts this helper key (revoked, or for another Square). Make a new one in Settings, delete'
  Write-Host "$keyPath and run this again."
  exit 1
}

function Send-Outbox {
  $sent = 0
  while ($outbox.Count -and $sent -lt 5) {
    $item = $outbox[0]
    $body = @{ event = 'ended'; run_id = [string]$item.run_id; exit_code = $(if ($null -ne $item.exit_code) { [int]$item.exit_code } else { $null }) }
    if ($null -ne $item.elapsed_ms) { $body.elapsed_ms = [long]$item.elapsed_ms }
    $r = Invoke-Square 'POST' '/api/helper/v1/runs' $body
    if ($r.status -eq 401) { Exit-Revoked }
    # Taken, or one the Square will never take (it never knew that run): either way done. Otherwise try again later.
    if ($r.ok -or $r.status -eq 400 -or $r.status -eq 404) { $outbox.RemoveAt(0); Save-Outbox; $sent++ } else { break }
  }
}

$clean = { param($s) ([string]$s) -replace '[\x00-\x1f\x7f]', '' }
Write-Host "TensorSquare helper: watching $($agents.Count) agent(s) at $base. Ctrl+C to stop."
try {
  while ($true) {
    Watch-Runs
    Send-Outbox
    $w = Invoke-Square 'GET' '/api/helper/v1/waiting' $null
    if ($w.status -eq 401) { Exit-Revoked }
    if (-not $w.ok) { Start-Sleep -Seconds 15; continue }
    # The Square paused, or an agent disabled, removed or taken off this helper key: its run stops now, not at its limit.
    $listed = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal)
    foreach ($item in @($w.data.agents)) { $listed[[string]$item.agent_id] = $true }
    foreach ($id in @($running.Keys)) {
      if ($w.data.paused -or -not $listed.ContainsKey($id)) {
        $run = $running[$id]
        Stop-Run $run
        Close-Run $run
        $running.Remove($id)
        Add-Outbox $run.run_id -4 ([long]((Get-Date) - $run.started).TotalMilliseconds)
        Write-Host "$(Stamp) stopped ${id}: $(if ($w.data.paused) { 'your Square is paused' } else { 'it is no longer active for this helper' })."
      }
    }
    if (-not $w.data.paused) {
      foreach ($item in @($w.data.agents)) {
        $id = [string]$item.agent_id
        if (-not ($item.waiting -gt 0) -or $running.ContainsKey($id) -or -not $agents.ContainsKey($id)) { continue }
        $agent = $agents[$id]
        $recent = @($starts[$id] | Where-Object { $_ -gt (Now-Ms) - 3600000 })
        if ($recent.Count -ge $agent.per_hour) { continue }
        # The Square agrees to this run right now, or it doesn't start (paused, disabled, revoked, nothing waiting, or
        # already running elsewhere): a count heard earlier is never enough.
        # And the connection it would run with, as its tool's settings say now: your Square agrees only if it is its own,
        # signed in as this agent.
        try { $conn = Get-Connection $agent } catch { Write-Host "$(Stamp) not starting ${id}: $(& $clean $_.Exception.Message)"; continue }
        $runId = [guid]::NewGuid().ToString()
        $body = @{ event = 'started'; run_id = $runId; agent_id = $id; tool = $agent.tool; minutes = $agent.minutes; mcp_url = $conn.url }
        if ($conn.key) { $body.key_sha256 = $conn.key }
        $claim = Invoke-Square 'POST' '/api/helper/v1/runs' $body
        if ($claim.status -eq 401) { Exit-Revoked }
        if (-not $claim.ok) {
          # No answer: the Square may have taken it, so end it there too (or the agent waits out its time limit).
          if ($claim.status -eq 0 -or $claim.status -ge 500) { Add-Outbox $runId -3 0 } # QC-ab4-16: nothing ran, so no time is counted
          elseif ($claim.status -ne 409) { Write-Host "$(Stamp) not starting ${id}: $(& $clean $claim.message)" }
          continue
        }
        $starts[$id] = @($recent + (Now-Ms))
        Save-Starts
        $what = if ($agent.write) { 'may write' } else { 'read-only' }
        Write-Host "$(Stamp) starting $($agent.tool) for $(& $clean $item.name) ($id) in $($agent.folder), $what."
        try {
          $run = Start-Run $agent
        } catch {
          Write-Host "$(Stamp) couldn't start $($agent.tool): $(& $clean $_.Exception.Message)"
          Add-Outbox $runId -2 0 # QC-ab4-16: it never started, so no time is counted
          continue
        }
        $running[$id] = @{ h = $run; run_id = $runId; started = (Get-Date); deadline = (Get-Date).AddMinutes($agent.minutes) }
      }
    }
    for ($i = 0; $i -lt $poll; $i++) { Start-Sleep -Seconds 1; Watch-Runs }
  }
} finally {
  Stop-All
}

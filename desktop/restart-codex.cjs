const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');

const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Find-Codex {
  $package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1
  if ($package) {
    [xml]$manifest = Get-Content -LiteralPath (Join-Path $package.InstallLocation 'AppxManifest.xml')
    $application = @($manifest.Package.Applications.Application) | Where-Object { $_.Executable -match '(^|[/\\])(ChatGPT|Codex)\.exe$' } | Select-Object -First 1
    if ($application) {
      $executable = [IO.Path]::GetFullPath((Join-Path $package.InstallLocation $application.Executable))
      if ($executable.StartsWith($package.InstallLocation + '\', [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $executable -PathType Leaf)) {
        return @{ executable = $executable; appId = $package.PackageFamilyName + '!' + $application.Id; version = $package.Version.ToString() }
      }
    }
  }
  # Resolve paths on this computer every time; portable data never stores an installation path.
  foreach ($folder in @('Programs\Codex', 'Programs\OpenAI\Codex', 'OpenAI\Codex\app')) {
    foreach ($name in @('Codex.exe', 'ChatGPT.exe')) {
      $executable = Join-Path (Join-Path $env:LOCALAPPDATA $folder) $name
      if (Test-Path -LiteralPath $executable -PathType Leaf) { return @{ executable = $executable; appId = $null } }
    }
  }
  $locations = @()
  foreach ($registry in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
    $locations += @(Get-ItemProperty -Path $registry -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^(OpenAI\s+)?Codex(\s|$)' -and $_.InstallLocation } | ForEach-Object { $_.InstallLocation })
  }
  foreach ($root in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'))) {
    if ($root) { $locations += Join-Path $root 'Codex' }
  }
  $candidates = @($locations | ForEach-Object {
    Join-Path $_ 'Codex.exe'
    Join-Path $_ 'ChatGPT.exe'
  })
  $candidates += @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('Codex.exe', 'ChatGPT.exe') -and $_.ExecutablePath } | ForEach-Object { $_.ExecutablePath })
  foreach ($executable in @($candidates | Select-Object -Unique)) {
    if ((Test-Path -LiteralPath $executable -PathType Leaf) -and (Get-Item -LiteralPath $executable).VersionInfo.ProductName -match '\bCodex\b') {
      return @{ executable = [IO.Path]::GetFullPath($executable); appId = $null }
    }
  }
  return $null
}
function Find-Processes($executable) {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $executable })
}
try {
  $target = Find-Codex
  if ($inputData.action -eq 'installation') {
    if (-not $target) { @{ installed = $false } | ConvertTo-Json -Compress; exit 0 }
    $version = $target.version
    if (-not $version) { $version = (Get-Item -LiteralPath $target.executable).VersionInfo.ProductVersion }
    @{ installed = $true; version = $version } | ConvertTo-Json -Compress
    exit 0
  }
  if (-not $target) { throw '未找到 Codex 桌面 App，请先安装或手动打开 Codex。' }
  $processes = @(Find-Processes $target.executable)
  if ($inputData.action -eq 'probe') {
    $roots = @($processes | Where-Object { $_.ParentProcessId -notin $processes.ProcessId })
    $startedAt = $null
    if ($roots.Count -gt 0) {
      $started = ($roots | Sort-Object CreationDate | Select-Object -First 1).CreationDate
      if ($started) { $startedAt = ([DateTimeOffset]$started.ToUniversalTime()).ToUnixTimeMilliseconds() }
    }
    $relay = $null
    if ($roots.Count -eq 1 -and $roots[0].CommandLine -match '(?:^|\s)--proxy-server=(http://127\.0\.0\.1:\d{1,5})(?:\s|$)') { $relay = $Matches[1] }
    @{ executable = $target.executable; running = $processes.Count -gt 0; startedAt = $startedAt; relay = $relay } | ConvertTo-Json -Compress
    exit 0
  }
  if ($inputData.action -ne 'restart' -or $target.executable -ne $inputData.expectedExecutable) { throw 'Codex 安装位置发生变化，请重新点击重启。' }
  $proxy = $inputData.proxy
  if ($inputData.openOnly -and $processes.Count) { throw 'Codex 已在运行，请重新点击打开。' }
  $taskbarPid = $null
  if ($proxy -and $proxy -notmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})$') { throw 'Codex 代理地址无效。' }
  if (-not $inputData.openOnly) {
  foreach ($item in $processes) {
    if ($item.ParentProcessId -notin $processes.ProcessId) {
      $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
      if ($process -and $process.MainWindowHandle -ne 0) { $null = $process.CloseMainWindow() }
    }
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while ((@(Find-Processes $target.executable)).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
  # Only stop GUI processes from the detected installation; never match CLI by name.
  foreach ($item in @(Find-Processes $target.executable)) {
    $live = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $item.ProcessId)
    if ($live -and $live.ExecutablePath -eq $target.executable) { Stop-Process -Id $live.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  while ((@(Find-Processes $target.executable)).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if ((@(Find-Processes $target.executable)).Count -gt 0) { throw '无法关闭 Codex，请检查权限或手动退出后重试。' }
  }
  if ($proxy) {
    # Direct launch preserves the process proxy. Explorer activation would discard it.
    # Clear HANDLE_FLAG_INHERIT on stdio handles so Codex does not keep Node's pipe open.
    $handles = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n); [DllImport("kernel32.dll")] public static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);' -Name 'RestartHandles' -Namespace 'Switchboard' -PassThru
    foreach ($id in @(-10, -11, -12)) {
      $h = $handles::GetStdHandle($id)
      if ($h -ne [IntPtr]::Zero -and $h -ne [IntPtr]::new(-1)) { $null = $handles::SetHandleInformation($h, 1, 0) }
    }
    $launch = [Diagnostics.ProcessStartInfo]::new($target.executable)
    $launch.UseShellExecute = $false
    $launch.WorkingDirectory = [IO.Path]::GetDirectoryName($target.executable)
    foreach ($name in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy')) { $launch.EnvironmentVariables[$name] = $proxy }
    foreach ($name in @('NO_PROXY','no_proxy')) { $launch.EnvironmentVariables[$name] = 'localhost,127.0.0.1,::1' }
    $launch.Arguments = '--proxy-server=' + $proxy + ' --proxy-bypass-list="localhost;127.0.0.1;[::1]"'
    $child = [Diagnostics.Process]::Start($launch)
    if (-not $child) { throw 'Codex 未能重新启动。' }
    if ($target.appId) { $taskbarPid = $child.Id }
    $child.Dispose()
  } elseif ($target.appId) {
    Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList ('shell:AppsFolder\' + $target.appId) -WindowStyle Hidden
  } else {
    Start-Process -FilePath $target.executable -WorkingDirectory ([IO.Path]::GetDirectoryName($target.executable)) -WindowStyle Hidden
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ((@(Find-Processes $target.executable)).Count -eq 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if ((@(Find-Processes $target.executable)).Count -eq 0) { throw 'Codex 已关闭，但未能重新启动，请从开始菜单打开 Codex。' }
  @{ restarted = $true; taskbarPid = $taskbarPid } | ConvertTo-Json -Compress
} catch {
  @{ error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 1
}
`;

function run(input) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    let output = '', settled = false, exitTimer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      fn(value);
    };
    const finish = code => {
      try {
        const result = JSON.parse(output.replace(/^\uFEFF/, '').trim());
        if (code || result.error) settle(reject, new Error(result.error || '重启 Codex 失败。'));
        else settle(resolve, result);
      } catch { settle(reject, new Error('无法识别 Codex 启动状态。')); }
    };
    const timer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      child.kill();
      settle(reject, new Error('重启 Codex 超时，请手动检查 Codex 是否已打开。'));
    }, 60000);
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', () => settle(reject, new Error('无法启动 Windows 重启服务。')));
    child.on('exit', code => {
      if (settled) return;
      exitTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, 500);
      exitTimer.unref?.();
    });
    child.on('close', code => finish(code));
    child.stdin.end(JSON.stringify(input));
  });
}

function restartInput(target, { proxy = null } = {}) {
  if (proxy !== null) {
    const match = typeof proxy === 'string' && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(proxy);
    if (!match || Number(match[1]) > 65535) throw new Error('Codex 代理地址无效。');
  }
  return { action: 'restart', expectedExecutable: target.executable, proxy, openOnly: target.running === false };
}

function repairTaskbar(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'vpn', 'Switchboard.Vpn.exe'),
    path.join(__dirname, '..', 'vpn', 'artifacts', 'broker', 'Switchboard.Vpn.exe'),
  ];
  const executable = candidates.find(file => file && existsSync(file));
  if (!executable) return;
  const child = spawn(executable, ['--codex-taskbar', String(pid)], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

module.exports = {
  probe: () => run({ action: 'probe' }),
  installation: () => run({ action: 'installation' }),
  async restart(target, options) {
    const { taskbarPid, ...result } = await run(restartInput(target, options));
    repairTaskbar(taskbarPid);
    return result;
  },
  restartInput,
};

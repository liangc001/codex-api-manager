const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const path = require('node:path');

// Do not pass NUL/pipe standard handles to a TUI. Explicit conhost plus
// CREATE_NEW_CONSOLE without STARTF_USESTDHANDLES gives real terminal handles.
// The helper reports lifecycle only; authentication output stays in its window.
const script = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public static class InteractiveConsole {
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  struct StartupInfo {
    public UInt32 cb; public string reserved, desktop, title;
    public UInt32 x,y,xSize,ySize,xChars,yChars,fill,flags;
    public UInt16 showWindow,reserved2; public IntPtr reservedPointer,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process,thread; public UInt32 processId,threadId; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern bool CreateProcessW(string app,StringBuilder command,IntPtr processAttributes,IntPtr threadAttributes,
    bool inheritHandles,UInt32 flags,IntPtr environment,string directory,ref StartupInfo startup,out ProcessInfo info);
  [DllImport("kernel32.dll")] static extern UInt32 WaitForSingleObject(IntPtr handle,UInt32 milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process,out UInt32 code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,UInt32 code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  struct ProcessEntry {
    public UInt32 size,usage,id;public UIntPtr heap;public UInt32 module,threads,parent;
    public Int32 priority;public UInt32 flags;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string exe;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(UInt32 flags,UInt32 id);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot,ref ProcessEntry entry);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot,ref ProcessEntry entry);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(UInt32 access,bool inherit,UInt32 id);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr process,UInt32 flags,StringBuilder name,ref UInt32 size);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
  [DllImport("kernel32.dll")] static extern UInt32 GetProcessId(IntPtr process);
  static IntPtr FindChild(UInt32 parent,string file,long hostCreated) {
    IntPtr snapshot=CreateToolhelp32Snapshot(2,0);
    if(snapshot==new IntPtr(-1)) return IntPtr.Zero;
    try {
      ProcessEntry row=new ProcessEntry();row.size=(UInt32)Marshal.SizeOf(typeof(ProcessEntry));
      if(Process32FirstW(snapshot,ref row)) do {
        if(row.parent!=parent) continue;
        IntPtr candidate=OpenProcess(0x100001|0x1000,false,row.id);
        if(candidate==IntPtr.Zero) continue;
        var name=new StringBuilder(32768);UInt32 length=32768;long created,exited,kernel,user;
        if(QueryFullProcessImageNameW(candidate,0,name,ref length) &&
          String.Equals(Path.GetFullPath(name.ToString()),Path.GetFullPath(file),StringComparison.OrdinalIgnoreCase) &&
          GetProcessTimes(candidate,out created,out exited,out kernel,out user) && created>=hostCreated) return candidate;
        CloseHandle(candidate);
      } while(Process32NextW(snapshot,ref row));
    } finally { CloseHandle(snapshot); }
    return IntPtr.Zero;
  }
  static readonly object sync=new object();
  static bool alive,cancelRequested;
  static void Report(string value) { lock(sync) { Console.Out.WriteLine(value); Console.Out.Flush(); } }
  static string Quote(string value) {
    if (value==null || value.IndexOf('\0')>=0) throw new InvalidOperationException();
    if(value.Length>0 && value.IndexOfAny(new char[]{' ','\t','\n','\v','"'})<0) return value;
    StringBuilder result=new StringBuilder("\""); int slashes=0;
    foreach(char ch in value) {
      if(ch=='\\') { slashes++; continue; }
      if(ch=='"') { result.Append('\\',slashes*2+1);result.Append('"'); }
      else { result.Append('\\',slashes);result.Append(ch); }
      slashes=0;
    }
    result.Append('\\',slashes*2);result.Append('"');return result.ToString();
  }
  public static void Run(string file,string[] args,string directory,bool cancelOnOwnerExit) {
    ProcessInfo info; StartupInfo startup=new StartupInfo();
    startup.cb=(UInt32)Marshal.SizeOf(typeof(StartupInfo));startup.title="agy";
    startup.flags=1;startup.showWindow=1;
    // Explicit conhost avoids a broken/default-terminal handoff hiding the TUI.
    string host=Path.Combine(Environment.GetEnvironmentVariable("SystemRoot"),"System32","conhost.exe");
    StringBuilder command=new StringBuilder(Quote(host)+" -ForceNoHandoff -- "+Quote(file));
    foreach(string arg in args) command.Append(" ").Append(Quote(arg));
    if(!CreateProcessW(host,command,IntPtr.Zero,IntPtr.Zero,false,0x10|0x400,IntPtr.Zero,directory,ref startup,out info))
      throw new InvalidOperationException();
    CloseHandle(info.thread);
    long hostCreated,hostExited,hostKernel,hostUser;
    if(!GetProcessTimes(info.process,out hostCreated,out hostExited,out hostKernel,out hostUser)) throw new InvalidOperationException();
    alive=true;
    Thread inputThread=new Thread(delegate() {
      try {
        string input;
        while((input=Console.In.ReadLine())!=null) {
          if(input=="cancel") { lock(sync) { if(alive) cancelRequested=true; } return; }
        }
        lock(sync) {
          if(alive && cancelOnOwnerExit) cancelRequested=true;
          else if(alive) Environment.Exit(0);
        }
      } catch { lock(sync) { if(alive && cancelOnOwnerExit) cancelRequested=true; } }
    });
    inputThread.IsBackground=true;inputThread.Start();
    Report("{\"event\":\"started\",\"pid\":"+info.processId+"}");
    IntPtr target=IntPtr.Zero;
    while(WaitForSingleObject(info.process,0)!=0 || (target!=IntPtr.Zero && WaitForSingleObject(target,0)!=0)) {
      if(target==IntPtr.Zero) {
        target=FindChild(info.processId,file,hostCreated);
        if(target!=IntPtr.Zero) Report("{\"event\":\"target\",\"pid\":"+GetProcessId(target)+"}");
      }
      lock(sync) { if(cancelRequested && target!=IntPtr.Zero && WaitForSingleObject(target,0)!=0) TerminateProcess(target,1); }
      Thread.Sleep(20);
    }
    // Restore credentials only after the actual auth process has stopped.
    if(target!=IntPtr.Zero) WaitForSingleObject(target,0xffffffff);
    UInt32 exitCode;GetExitCodeProcess(target!=IntPtr.Zero?target:info.process,out exitCode);
    if(target!=IntPtr.Zero) CloseHandle(target);
    lock(sync) { alive=false;CloseHandle(info.process); }
    Report("{\"event\":\"exit\",\"code\":"+exitCode+"}");
  }
}
'@
try {
  $spec=[Console]::In.ReadLine() | ConvertFrom-Json
  if (!$spec.file -or !$spec.cwd) { throw 'Invalid console request' }
  [InteractiveConsole]::Run($spec.file,[string[]]$spec.args,$spec.cwd,[bool]$spec.cancelOnOwnerExit)
} catch { [Console]::Out.WriteLine('{"event":"error"}') }
`;

function openWindowsConsole(file, args, { cwd, env = process.env, cancelOnOwnerExit = false } = {}) {
  if (process.platform !== 'win32' || !path.isAbsolute(file) || !path.isAbsolute(cwd || '') || !Array.isArray(args) ||
      args.some(value => typeof value !== 'string' || value.includes('\0'))) throw new Error('无效的 Windows 终端启动参数。');
  const handle = new EventEmitter(); handle.pid = null; handle.helperPid = null;
  const helper = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  handle.helperPid = helper.pid;
  let started = false, finished = false, exited = false, targetPid = null, lineBytes = 0;
  const failed = () => {
    if (finished) return;
    finished = true; clearTimeout(timer);
    handle.failure = new Error(started ? '登录窗口状态暂时无法确认，请关闭该窗口后重试恢复。' : '无法创建 agy 交互终端，请重试。');
    handle.emit('error', handle.failure);
  };
  const timer = setTimeout(() => { helper.stdin.end(); failed(); }, 20000);
  helper.stdin.on('error', () => {}); helper.stderr.resume();
  const lines = createInterface({ input: helper.stdout });
  lines.on('line', line => {
    lineBytes += Buffer.byteLength(line);
    if (lineBytes > 8192) { helper.stdin.end(); failed(); return; }
    try {
      const event = JSON.parse(line);
      if (event.event === 'started' && !started && Number.isInteger(event.pid) && event.pid > 0) {
        clearTimeout(timer); started = true; handle.pid = event.pid; handle.emit('spawn');
      } else if (event.event === 'target' && started && !targetPid && Number.isInteger(event.pid) && event.pid > 0) {
        targetPid = event.pid;
      } else if (event.event === 'exit' && started && !finished && Number.isInteger(event.code)) {
        exited = finished = true; handle.exitCode = event.code; clearTimeout(timer); handle.emit('exit', event.code); helper.stdin.end();
      } else failed();
    } catch { failed(); }
  });
  helper.once('error', failed);
  helper.once('close', () => { lines.close(); if (!finished) failed(); });
  handle.kill = () => {
    if (!started || finished || helper.stdin.destroyed) return false;
    helper.stdin.write('cancel\n'); return true;
  };
  handle.unref = () => helper.unref();
  handle.release = () => helper.stdin.end();
  handle.hasExited = () => {
    if (exited) return true;
    if (!targetPid) return false;
    // A failed helper or an exited console host does not prove auth has exited.
    const absent = pid => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
    return absent(targetPid) && absent(handle.pid);
  };
  helper.once('spawn', () => helper.stdin.write(JSON.stringify({ file, args, cwd, cancelOnOwnerExit }) + '\n'));
  return handle;
}

module.exports = { openWindowsConsole };

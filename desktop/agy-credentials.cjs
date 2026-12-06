const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

// Fixed Windows Credential Manager namespace. Secrets travel through pipes only.
const script = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AgyCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Entry {
    public UInt32 Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 BlobSize;
    public IntPtr Blob;
    public UInt32 Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  public sealed class Snapshot {
    public string blob, userName, comment, alias;
    public UInt32 persist, flags;
  }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ReadNative(string target, UInt32 type, UInt32 flags, out IntPtr value);
  [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool WriteNative(ref Entry value, UInt32 flags);
  [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool DeleteNative(string target, UInt32 type, UInt32 flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr value);
  static void Target(string target) {
    if (target != "gemini:antigravity" && !System.Text.RegularExpressions.Regex.IsMatch(target, @"^ApiSwitchboard\.AgyTest\.[a-f0-9-]{36}$"))
      throw new InvalidOperationException();
  }
  public static Snapshot Read(string target) {
    Target(target); IntPtr pointer;
    if (!ReadNative(target, 1, 0, out pointer)) {
      if (Marshal.GetLastWin32Error()==1168) return null;
      throw new Win32Exception();
    }
    try {
      Entry item=(Entry)Marshal.PtrToStructure(pointer, typeof(Entry));
      if (item.AttributeCount!=0 || item.Flags!=0 || item.BlobSize>5120) throw new InvalidOperationException();
      byte[] bytes=new byte[item.BlobSize]; Marshal.Copy(item.Blob,bytes,0,bytes.Length);
      return new Snapshot {blob=Convert.ToBase64String(bytes),userName=item.UserName ?? "",comment=item.Comment ?? "",alias=item.TargetAlias ?? "",persist=item.Persist,flags=item.Flags};
    } finally { CredFree(pointer); }
  }
  public static void Write(string target,string blob,string user,string comment,string alias,UInt32 persist,UInt32 flags) {
    Target(target); byte[] bytes=Convert.FromBase64String(blob);
    if (bytes.Length==0 || bytes.Length>5120 || persist<1 || persist>3 || flags!=0) throw new InvalidOperationException();
    IntPtr pointer=Marshal.AllocCoTaskMem(bytes.Length);
    try {
      Marshal.Copy(bytes,0,pointer,bytes.Length);
      Entry item=new Entry {Flags=flags,Type=1,TargetName=target,Comment=comment,BlobSize=(UInt32)bytes.Length,Blob=pointer,Persist=persist,UserName=user,TargetAlias=alias};
      if (!WriteNative(ref item,0)) throw new Win32Exception();
    } finally { Marshal.FreeCoTaskMem(pointer); Array.Clear(bytes,0,bytes.Length); }
  }
  public static void Delete(string target) {
    Target(target);
    if (!DeleteNative(target,1,0) && Marshal.GetLastWin32Error()!=1168) throw new Win32Exception();
  }
}
'@
try {
  $inputData=[Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($inputData.op -eq 'owner') {
    $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':' + [Environment]::MachineName
    [Console]::Out.Write((@{ok=$true;owner=$owner} | ConvertTo-Json -Compress));exit
  }
  $current=[AgyCredential]::Read($inputData.target)
  if ($inputData.op -eq 'read') {
    [Console]::Out.Write((@{ok=$true;entry=$current} | ConvertTo-Json -Depth 5 -Compress));exit
  }
  if ($inputData.op -ne 'replace') { throw 'Invalid operation' }
  $same=($null -eq $current -and $null -eq $inputData.before) -or ($null -ne $current -and $null -ne $inputData.before -and
    $current.blob -ceq $inputData.before.blob -and $current.userName -ceq $inputData.before.userName -and
    $current.comment -ceq $inputData.before.comment -and $current.alias -ceq $inputData.before.alias -and
    $current.persist -eq $inputData.before.persist -and $current.flags -eq $inputData.before.flags)
  if (!$same) { [Console]::Out.Write('{"ok":false,"conflict":true}');exit }
  if ($null -eq $inputData.after) { [AgyCredential]::Delete($inputData.target) }
  else {
    $next=$inputData.after
    [AgyCredential]::Write($inputData.target,$next.blob,$next.userName,$next.comment,$next.alias,$next.persist,$next.flags)
  }
  [Console]::Out.Write('{"ok":true}')
} catch { [Console]::Out.Write('{"ok":false}') }
`;

class AgyCredentials {
  constructor({ target = 'gemini:antigravity' } = {}) {
    if (target !== 'gemini:antigravity' && !/^ApiSwitchboard\.AgyTest\.[a-f0-9-]{36}$/.test(target)) throw new Error('无效的 agy 凭据位置。');
    this.target = target;
  }
  invoke(op, input = {}) {
    if (process.platform !== 'win32') return Promise.reject(new Error('agy 账号管理需要 Windows。'));
    return new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const fail = () => reject(new Error('无法访问 agy 的 Windows 登录凭据。'));
      const chunks = []; let bytesRead = 0, oversized = false;
      const timer = setTimeout(() => { child.kill(); fail(); }, 15000);
      child.stdout.on('data', bytes => { chunks.push(bytes); bytesRead += bytes.length; if (bytesRead > 32768) { oversized = true; child.kill(); } });
      child.stderr.resume(); child.stdin.on('error', () => {});
      child.once('error', () => { clearTimeout(timer); fail(); });
      child.once('close', code => {
        clearTimeout(timer);
        try {
          if (code || oversized) throw new Error();
          const reply = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
          if (reply.conflict) return reject(new Error('agy 登录已被其他程序更改，未覆盖现有账号。'));
          if (!reply.ok) throw new Error();
          resolve(reply);
        } catch { fail(); }
      });
      child.stdin.end(JSON.stringify({ op, target: this.target, ...input }));
    });
  }
  async owner() {
    if (!this.ownerId) this.ownerId = crypto.createHash('sha256').update((await this.invoke('owner')).owner).digest('hex');
    return this.ownerId;
  }
  async read({ cached = false } = {}) {
    if (cached && this.readAt && Date.now() - this.readAt < 2000) return this.cachedEntry;
    this.cachedEntry = (await this.invoke('read')).entry; this.readAt = Date.now(); return this.cachedEntry;
  }
  async replace(before, after) { this.readAt = 0; await this.invoke('replace', { before, after }); }
}

module.exports = { AgyCredentials };

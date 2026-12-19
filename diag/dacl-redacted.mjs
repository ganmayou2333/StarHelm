// Temporary diagnostic for #125. Reports DACL structure of a synthetic file.
// Prints SID kinds, ACE types/flags/rights and icacls exit only.
// Never prints user names, paths, or any token value.
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as acl from '../dist/src/hub/windows-acl.js';

const kind = (sid) => (sid.startsWith('S-1-5-21') ? 'user' : sid);
const dir = mkdtempSync(path.join(tmpdir(), 'dacl-diag-'));
const file = path.join(dir, 'synthetic.tmp');
try {
  writeFileSync(file, 'synthetic-not-a-token', { mode: 0o600 });
  // Reproduce the runner condition: an explicit ACE for the built-in
  // Administrator (RID 500) that the protection step must remove.
  const ps = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', "(Get-LocalUser | Where-Object { $_.SID.Value -like 'S-1-5-21-*-500' } | Select-Object -First 1).SID.Value"],
    { encoding: 'utf8' });
  const rid500 = (ps.stdout || '').trim();
  if (process.env.DACL_SEED === '1' && /^S-1-5-21-[0-9-]+-500$/.test(rid500)) {
    spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), [file, '/grant', '*' + rid500 + ':(R)'], { encoding: 'utf8' });
    console.log('SEED_RID500_ACE=applied');
  } else {
    console.log('SEED_RID500_ACE=not-seeded');
  }
  const allowed = acl.allowedWindowsTokenSids();
  console.log('ALLOWED_KINDS=' + allowed.map(kind).join(','));
  console.log('NODE_VERSION=' + process.version);
  const before = acl.readWindowsTokenAcl(file);
  console.log('BEFORE protected=' + before.protected + ' count=' + before.entries.length);
  before.entries.forEach((e, i) => console.log(
    'BEFORE_ACE' + i + ' kind=' + kind(e.sid) + ' type=' + e.type + ' flags=' + e.flags +
    ' rights=' + e.rights + ' inAllow=' + allowed.includes(e.sid)));
  const args = acl.buildWindowsTokenProtectionArgs(file, before);
  // Show only the shape of the plan: flags and SID kinds, not paths.
  console.log('PLAN_SHAPE=' + args.slice(1).map((a) => (a.startsWith('*') ? '*' + kind(a.slice(1)) : a)).join(' '));
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const r = spawnSync(system32, [file, ...args.slice(1)], { encoding: 'utf8' });
  console.log('ICACLS_EXIT=' + r.status + ' err=' + (r.error ? 'spawn' : 'none'));
  const out = ((r.stdout || '') + (r.stderr || '')).split(/\r?\n/)
    .map((l) => l.replace(/[A-Za-z]:\\[^\s"]*/g, '<path>'))
    .map((l) => l.replace(/S-1-5-21-[0-9-]+/g, '<user-sid>'))
    .filter((l) => l.trim() !== '');
  console.log('ICACLS_OUT_LINES=' + out.length);
  out.slice(0, 12).forEach((l, i) => console.log('ICACLS_OUT' + i + '=' + l.replace(/[^\x20-\x7e]/g, '?')));
  // Compare the production read (icacls /save) with a Win32 SDDL read
  // (ConvertSecurityDescriptorToStringSecurityDescriptorW), as the test helper does.
  // Report counts and whether the alias LA appears. No names, paths or token values.
  const probeLines = [
    "$csharp = @'",
    "using System; using System.Runtime.InteropServices;",
    "public static class SddlProbe {",
    "  [DllImport(\"advapi32.dll\", SetLastError=true, CharSet=CharSet.Unicode)] static extern uint GetNamedSecurityInfoW(string p, int t, uint i, out IntPtr o, out IntPtr g, out IntPtr d, out IntPtr s, out IntPtr sd);",
    "  [DllImport(\"advapi32.dll\", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint info, out IntPtr str, out uint len);",
    "  [DllImport(\"kernel32.dll\")] static extern IntPtr LocalFree(IntPtr h);",
    "  public static string Read(string path) { IntPtr o,g,d,s,sd; GetNamedSecurityInfoW(path,1,4,out o,out g,out d,out s,out sd); IntPtr t; uint l; ConvertSecurityDescriptorToStringSecurityDescriptorW(sd,1,4,out t,out l); string r = Marshal.PtrToStringUni(t); LocalFree(t); return r; }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $csharp",
    "[SddlProbe]::Read('" + "__PATH__" + "')",
  ].join("\n");
  const probeScript = probeLines.replace("__PATH__", file.replace(/'/g, "''"));
  const probe = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', probeScript], { encoding: 'utf8' });
  const win32Sddl = (probe.stdout || '').trim();
  const dPart = (win32Sddl.match(/D:[^\r\n]*/) || [''])[0];
  console.log('WIN32_SDDL_OK=' + (probe.status === 0 && dPart.length > 0));
  console.log('WIN32_SDDL_ACE_COUNT=' + (dPart.match(/\(A;/g) || []).length);
  console.log('WIN32_SDDL_HAS_LA=' + /;LA\)/.test(dPart));
  const icaclsRead = acl.readWindowsTokenAcl(file);
  console.log('ICACLS_SAVE_ACE_COUNT=' + icaclsRead.entries.length);
  console.log('ICACLS_SAVE_HAS_RID500=' + icaclsRead.entries.some((e) => /^S-1-5-21-[0-9-]+-500$/.test(e.sid)));
  try {
    acl.verifyWindowsTokenFile(file);
    console.log('VERIFY=ok');
  } catch (err) {
    console.log('VERIFY=fail');
  }
  const after = acl.readWindowsTokenAcl(file);
  console.log('AFTER protected=' + after.protected + ' count=' + after.entries.length + ' matches=' + acl.isAllowedWindowsTokenAcl(after));
  after.entries.forEach((e, i) => console.log(
    'AFTER_ACE' + i + ' kind=' + kind(e.sid) + ' type=' + e.type + ' flags=' + e.flags +
    ' rights=' + e.rights + ' inAllow=' + allowed.includes(e.sid)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

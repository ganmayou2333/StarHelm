using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace StarHelm.Launcher;

internal sealed record ProfileInfo(
  bool Created,
  bool Reused,
  string CreateHResult,
  string DeriveHResult,
  bool FolderResolved,
  string FolderPath);

internal sealed class AppContainer : IDisposable
{
  // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS). Only this result permits deriving
  // an existing SID; a successful derive alone never proves profile existence.
  private const int AlreadyExists = unchecked((int)0x800700B7);

  internal SecurityIdentifier Sid { get; }
  internal ProfileInfo Info { get; }

  internal AppContainer(string name)
  {
    int create = CreateAppContainerProfile(name, name, "StarHelm trusted launcher", 0, 0, out nint sid);
    bool created = create == 0;
    int derive = -1;
    nint identity;
    if (created)
    {
      identity = sid;
    }
    else if (create == AlreadyExists)
    {
      derive = DeriveAppContainerSidFromAppContainerName(name, out nint derived);
      if (derive != 0) Marshal.ThrowExceptionForHR(derive);
      identity = derived;
    }
    else
    {
      Marshal.ThrowExceptionForHR(create);
      throw new InvalidOperationException("CreateAppContainerProfile failed without an HRESULT");
    }

    try
    {
      Sid = new SecurityIdentifier(identity);
      int folderHr = GetAppContainerFolderPath(Sid.Value, out nint folder);
      string path = folderHr == 0 && folder != 0 ? Marshal.PtrToStringUni(folder) ?? string.Empty : string.Empty;
      if (folder != 0) Marshal.FreeCoTaskMem(folder);
      if (folderHr != 0 || string.IsNullOrWhiteSpace(path))
        throw new InvalidOperationException($"AppContainer profile folder is not resolvable (hr=0x{folderHr:X8})");
      Info = new ProfileInfo(created, !created, $"0x{create:X8}",
        derive < 0 ? "not-called" : $"0x{derive:X8}", true, path);
    }
    finally { FreeSid(identity); }
  }

  // Profiles are deliberately persistent: a launch must not depend on a
  // short-lived profile that disappears with one verification process.
  public void Dispose() { }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int CreateAppContainerProfile(string name, string displayName, string description, nint caps, uint count, out nint sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int DeriveAppContainerSidFromAppContainerName(string name, out nint sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int GetAppContainerFolderPath(string sid, out nint path);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int DeleteAppContainerProfile(string name);
  [DllImport("advapi32.dll")]
  private static extern nint FreeSid(nint sid);
}

internal sealed record RunRequest(
  LauncherConfig Config,
  string LauncherPath,
  string ConfigPath,
  string LaunchId,
  string Purpose,
  string Executable,
  IReadOnlyList<string> Arguments,
  string WorkingDirectory,
  string AuditPath,
  uint TimeoutMs,
  SecurityIdentifier ProfileSid,
  System.Diagnostics.Process? HostProcess);

internal sealed record RunResult(int ExitCode, bool TimedOut, uint ActiveProcesses, long DurationMs, string Status);

internal static unsafe class IsolationEngine
{
  private const nuint SecurityCapabilitiesAttribute = 0x00020009;
  private const nuint HandleListAttribute = 0x00020002;
  private const nuint JobListAttribute = 0x0002000D;
  private const uint TimeoutExitCode = 123;
  private const uint CancelExitCode = 130;

  internal static RunResult Run(RunRequest request)
  {
    var clock = System.Diagnostics.Stopwatch.StartNew();
    // The claim is written before anything slow: from this moment a recovery can
    // only ever see "unconfirmed", never "never-started", while this launcher is
    // still moving towards CreateProcessW.
    WriteReceipt(request, "claim", null, null, null);
    try
    {
      // "job-only" confines the process tree and nothing else: the payload
      // keeps the caller's own token and carries its own sandbox. StarHelm
      // must not pretend to restrict it — the mechanism name says so, and the
      // report states where the write boundary comes from.
      bool jobOnly = string.Equals(request.Config.TokenMode ?? "appcontainer", "job-only", StringComparison.Ordinal);
      WorkDirectoryGrant? grant = jobOnly
        ? null
        : new WorkDirectoryGrant(request.WorkingDirectory, request.ProfileSid, request.Config.AuditDir, request.LaunchId);
      try
      {
      string stagedExecutable = StageExecutable(request, jobOnly);
      string command = BuildCommand(stagedExecutable, request.Arguments);
      using var job = NewJob();
      using var stdio = new CheckStdio();
      if (!jobOnly)
      {
        GrantTraverseOn(Path.GetDirectoryName(request.Config.AuditDir), request.ProfileSid);
        GrantTraverseOn(request.Config.AuditDir, request.ProfileSid);
        GrantTraverseOn(Path.Combine(request.Config.AuditDir, "runtime"), request.ProfileSid);
        GrantTraverseOn(Path.GetDirectoryName(request.WorkingDirectory), request.ProfileSid);
      }

      byte[] sidBytes = new byte[request.ProfileSid.BinaryLength];
      request.ProfileSid.GetBinaryForm(sidBytes, 0);
      uint exitCode;
      bool timedOut = false;
      string disposition;
      // Optional AppContainer capabilities (Codex purposes only): the model
      // client must reach the model service. The capabilities are derived from
      // their names by Windows and must stay alive until the process is created.
      CapabilitySet capabilities = CapabilitySet.Derive(jobOnly ? null : request.Config.Capabilities);
      try
      {
        if (jobOnly)
        {
          exitCode = CreateAndWait(request, stagedExecutable, job, command, BuildEnvironment(request.Config), null, stdio, out disposition, Array.Empty<string>(), restrictToken: false);
        }
        else
        {
          fixed (byte* sidPointer = sidBytes)
          {
            SecurityCapabilities caps = capabilities.Apply(new SecurityCapabilities { AppContainerSid = (nint)sidPointer });
            exitCode = CreateAndWait(request, stagedExecutable, job, command, BuildEnvironment(request.Config), &caps, stdio, out disposition, capabilities.CapabilitySids, restrictToken: true);
          }
        }
        if (exitCode == TimeoutExitCode && disposition == "exited") timedOut = true;
      }
      finally
      {
        capabilities.Dispose();
      }
      uint active = DrainJob(job);
      WriteReceipt(request, "closed", null, checked((int)exitCode), disposition, active);
      clock.Stop();
      var result = new RunResult(checked((int)exitCode), timedOut, active, clock.ElapsedMilliseconds, disposition);
      WriteAudit(request, result, command);
      return result;
      }
      finally { grant?.Dispose(); }
    }
    catch (Exception)
    {
      // A refused or failed launch already wrote a claim; it must not linger as
      // an unclosed receipt, so record that nothing ran and surface the failure.
      WriteReceipt(request, "closed", null, 0, "refused", 0);
      throw;
    }
  }

  private static string BuildCommand(string executable, IReadOnlyList<string> args)
  {
    var text = new StringBuilder(Quote(executable));
    foreach (string arg in args) text.Append(' ').Append(Quote(arg));
    return text.ToString();
  }

  private static string Quote(string value)
  {
    var text = value.Replace("\"", "\\\"", StringComparison.Ordinal);
    if (text.EndsWith("\\", StringComparison.Ordinal)) text += '\\';
    return '"' + text + '"';
  }

  /// <summary>
  /// Builds the payload environment. Only three variables are always present;
  /// anything else must be named in the config's envAllowlist, so the host
  /// environment never leaks wholesale into the AppContainer.
  /// </summary>
  private static string BuildEnvironment(LauncherConfig config)
  {
    string systemRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
    string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
      ["DOTNET_EnableDiagnostics"] = "0",
      ["LOCALAPPDATA"] = local,
      ["SystemRoot"] = systemRoot,
    };
    if (string.Equals(config.TokenMode ?? "appcontainer", "job-only", StringComparison.Ordinal))
    {
      // A job-only payload keeps the caller's token and carries its own sandbox,
      // so it needs the ordinary Windows environment. Without SystemDrive/TEMP/
      // USERPROFILE its tools resolve literal "%SystemDrive%" paths inside the
      // working copy: a real Codex CLI wrote a stray directory there.
      foreach (string name in new[] { "SystemDrive", "PATH", "TEMP", "TMP", "USERPROFILE", "USERNAME", "COMSPEC", "PATHEXT", "ProgramData", "ProgramFiles" })
      {
        string? value = Environment.GetEnvironmentVariable(name);
        if (!string.IsNullOrEmpty(value)) values[name] = value;
      }
    }
    if (config.EnvAllowlist is not null)
      foreach (string name in config.EnvAllowlist)
      {
        if (!ConfigLoader.IsAllowedEnvName(name) || values.ContainsKey(name)) continue;
        string? value = Environment.GetEnvironmentVariable(name);
        if (string.IsNullOrEmpty(value)) continue;
        values[name] = value;
      }
    var text = new StringBuilder();
    foreach (var pair in values) text.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
    text.Append('\0');
    return text.ToString();
  }

  /// <summary>
  /// Derives AppContainer capability SIDs from their names and keeps the native
  /// buffers alive for the lifetime of the process creation.
  /// </summary>
  private sealed class CapabilitySet : IDisposable
  {
    // Buffers the OS allocated (LocalAlloc) and buffers this code allocated
    // (Marshal.AllocHGlobal) must be released with their own deallocator.
    private readonly List<nint> apiBuffers = [];
    private readonly List<nint> ownBuffers = [];

    internal static CapabilitySet Derive(IReadOnlyList<string>? names)
    {
      var set = new CapabilitySet();
      if (names is null || names.Count == 0) return set;
      foreach (string name in names)
      {
        if (!DeriveCapabilitySidsFromName(name, out nint attributeSids, out uint attributeCount,
              out nint nameSids, out uint nameCount))
          throw new InvalidOperationException($"DeriveCapabilitySidsFromName failed for {name}");
        set.apiBuffers.Add(attributeSids);
        set.apiBuffers.Add(nameSids);
        // SECURITY_CAPABILITIES.Capabilities takes the *name* SID array; the
        // attribute array describes the AppContainer SID itself. The kernel
        // only honours a capability whose group attribute is enabled, so the
        // flag is set on the array Windows handed back.
        int entrySize = Marshal.SizeOf<SidAndAttributes>();
        for (uint i = 0; i < nameCount; i++)
        {
          IntPtr sidPointer = Marshal.ReadIntPtr(nameSids, checked((int)(i * (uint)entrySize)));
          set.CapabilitySids.Add(new SecurityIdentifier(sidPointer).Value);
        }
        set.capabilityChunks.Add((nameSids, nameCount));
      }
      return set;
    }

    private readonly List<(nint Ptr, uint Count)> capabilityChunks = [];

    /// <summary>The capability SIDs the token is expected to carry.</summary>
    internal List<string> CapabilitySids { get; } = [];

    internal SecurityCapabilities Apply(SecurityCapabilities caps)
    {
      if (capabilityChunks.Count == 0) return caps;
      // The kernel only honours a capability whose group attribute is enabled.
      // The SID pointers are reused from the array Windows returned (that
      // buffer stays alive until the process has been created); only the
      // attribute word is written into this launcher's own copy.
      var chunk = capabilityChunks[0];
      int entrySize = Marshal.SizeOf<SidAndAttributes>();
      nint array = Marshal.AllocHGlobal(checked((int)(chunk.Count * (uint)entrySize)));
      ownBuffers.Add(array);
      for (uint i = 0; i < chunk.Count; i++)
      {
        int offset = checked((int)(i * (uint)entrySize));
        Marshal.WriteIntPtr(array, offset, Marshal.ReadIntPtr(chunk.Ptr, offset));
        Marshal.WriteInt32(array, offset + IntPtr.Size, unchecked((int)GroupEnabled));
      }
      caps.Capabilities = array;
      caps.Count = chunk.Count;
      return caps;
    }

    public void Dispose()
    {
      foreach (nint buffer in ownBuffers) Marshal.FreeHGlobal(buffer);
      ownBuffers.Clear();
      foreach (nint buffer in apiBuffers) LocalFree(buffer);
      apiBuffers.Clear();
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern nint LocalFree(nint memory);

    // kernel32 does not forward this export; it lives in kernelbase.dll.
    [DllImport("kernelbase.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool DeriveCapabilitySidsFromName(
      string capabilityName,
      out nint capabilityAttributeSids, out uint capabilityAttributeSidsCount,
      out nint capabilityNameSids, out uint capabilityNameSidsCount);

  }

  private static SafeFileHandle NewJob()
  {
    SafeFileHandle job = CreateJobObjectW(0, null);
    try
    {
      Require(!job.IsInvalid, "CreateJobObjectW");
      var limits = new ExtendedJobLimits { Basic = new BasicJobLimits { Flags = 0x00002000 /* KILL_ON_JOB_CLOSE */ } };
      Require(SetInformationJobObject(job, 9, ref limits, (uint)sizeof(ExtendedJobLimits)), "SetInformationJobObject");
      return job;
    }
    catch { job.Dispose(); throw; }
  }

  private static uint CreateAndWait(RunRequest request, string stagedExecutable, SafeFileHandle job, string command, string environment,
    SecurityCapabilities* caps, CheckStdio stdio, out string disposition, IReadOnlyList<string> expectedCapabilitySids,
    bool restrictToken)
  {
    disposition = "exited";
    int attributeCount = restrictToken ? 3 : 2;
    nuint size = 0;
    if (InitializeProcThreadAttributeList(0, attributeCount, 0, ref size) || Marshal.GetLastWin32Error() != 122 || size == 0)
      throw new InvalidOperationException("Could not size process attributes");
    nint list = Marshal.AllocHGlobal(checked((nint)size));
    try
    {
      Require(InitializeProcThreadAttributeList(list, attributeCount, 0, ref size), "InitializeProcThreadAttributeList");
      try
      {
        if (restrictToken)
          Require(UpdateProcThreadAttribute(list, 0, SecurityCapabilitiesAttribute, (nint)caps, (nuint)sizeof(SecurityCapabilities), 0, 0), "SECURITY_CAPABILITIES");
        nint jobValue = job.DangerousGetHandle();
        Require(UpdateProcThreadAttribute(list, 0, JobListAttribute, (nint)(&jobValue), (nuint)sizeof(nint), 0, 0), "JOB_LIST");
        nint* handles = stackalloc nint[3] { stdio.InputHandle, stdio.OutputHandle, stdio.ErrorHandle };
        Require(UpdateProcThreadAttribute(list, 0, HandleListAttribute, (nint)handles, (nuint)(3 * sizeof(nint)), 0, 0), "HANDLE_LIST");
        var startup = new StartupInfoEx
        {
          Info = new StartupInfo
          {
            Size = (uint)sizeof(StartupInfoEx), Flags = 0x00000100,
            StdIn = handles[0], StdOut = handles[1], StdErr = handles[2],
          },
          Attributes = list,
        };
        const uint flags = 0x00000004 | 0x00000400 | 0x00080000 | 0x08000000;
        ProcessInfo info;
        // The host may have died after the early check: this is the last moment
        // before a payload can exist, so re-check with the held handle.
        if (request.HostProcess is { HasExited: true })
        {
          disposition = "host-gone";
          WriteReceipt(request, "closed", null, 0, "host-gone", 0);
          return 0;
        }
        WriteReceipt(request, "claim", null, null, null);
        fixed (char* env = environment)
        {
          if (!CreateProcessW(stagedExecutable, new StringBuilder(command), 0, 0, true, flags, (nint)env, request.WorkingDirectory, ref startup, out info))
          {
            int code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, $"CreateProcessW failed for [{command}] in [{request.WorkingDirectory}]: {new Win32Exception(code).Message}");
          }
        }
        using var process = new SafeFileHandle(info.Process, ownsHandle: true);
        using var thread = new SafeFileHandle(info.Thread, ownsHandle: true);
        bool resumed = false;
        try
        {
          VerifyBeforeResume(process, job, request.ProfileSid, expectedCapabilitySids, restrictToken);
          WriteReceipt(request, "armed", info.Pid, null, null);
          Require(ResumeThread(thread) == 1, "ResumeThread");
          resumed = true;
          // Waiting in slices keeps the launcher responsive to a host-requested
          // stop, which writes <auditDir>/<launchId>.cancel. The file carries the
          // host's reason: a check that ran out of time and an operator cancel
          // both wind the job down, but the receipt must not call a timeout a
          // cancellation.
          uint waitedMs = 0;
          uint wait;
          while ((wait = WaitForSingleObject(process, 500)) == 258)
          {
            waitedMs += 500;
            if (waitedMs >= request.TimeoutMs)
            {
              Require(TerminateJobObject(job, TimeoutExitCode), "TerminateJobObject (timeout)");
              Require(WaitForSingleObject(process, 5000) == 0, "wait for timed-out process");
              disposition = "timeout";
              return TimeoutExitCode;
            }
            string sentinel = Path.Combine(request.Config.AuditDir, $"{request.LaunchId}.cancel");
            if (File.Exists(sentinel))
            {
              bool timedOutByHost = SentinelRequestsTimeout(sentinel);
              uint stopExitCode = timedOutByHost ? TimeoutExitCode : CancelExitCode;
              Require(TerminateJobObject(job, stopExitCode), timedOutByHost ? "TerminateJobObject (timeout)" : "TerminateJobObject (cancelled)");
              Require(WaitForSingleObject(process, 5000) == 0, timedOutByHost ? "wait for timed-out process" : "wait for cancelled process");
              disposition = timedOutByHost ? "timeout" : "cancelled";
              return stopExitCode;
            }
          }
          Require(wait == 0, "WaitForSingleObject");
          Require(GetExitCodeProcess(process, out uint code), "GetExitCodeProcess");
          return code;
        }
        finally { if (!resumed) Require(TerminateProcess(process, 2), "TerminateProcess (rejected suspended payload)"); }
      }
      finally { DeleteProcThreadAttributeList(list); }
    }
    finally { Marshal.FreeHGlobal(list); }
  }

  /// <summary>
  /// Reads the host's stop reason from the sentinel file. The host publishes the
  /// content atomically, so an empty read means the file is being replaced; it is
  /// retried briefly rather than misread as a cancellation. An unreadable file or
  /// an unknown reason stays a plain cancellation: fail-safe here means not
  /// claiming a timeout nobody asked for.
  /// </summary>
  private static bool SentinelRequestsTimeout(string sentinel)
  {
    for (int attempt = 0; attempt < 3; attempt++)
    {
      try
      {
        string text = File.ReadAllText(sentinel).Trim();
        if (text.Length > 0) return text.Equals("timeout", StringComparison.OrdinalIgnoreCase);
      }
      catch { return false; }
      Thread.Sleep(20);
    }
    return false;
  }

  private static uint DrainJob(SafeFileHandle job)
  {
    Require(TerminateJobObject(job, TimeoutExitCode), "TerminateJobObject (drain)");
    var clock = System.Diagnostics.Stopwatch.StartNew();
    do
    {
      Require(QueryInformationJobObject(job, 1, out JobAccounting accounting, (uint)sizeof(JobAccounting), 0), "QueryInformationJobObject");
      if (accounting.ActiveProcesses == 0) return 0;
      Thread.Sleep(20);
    } while (clock.ElapsedMilliseconds < 5000);
    throw new TimeoutException("Job did not report zero active processes");
  }

  /// <summary>
  /// The payload token must be an AppContainer token for the expected profile
  /// and must carry exactly the configured capabilities — nothing more. The
  /// checks purpose configures none, so its payload stays capability-free.
  /// </summary>
  private static void VerifyBeforeResume(SafeFileHandle process, SafeFileHandle job, SecurityIdentifier expected,
    IReadOnlyList<string> expectedCapabilitySids, bool restrictToken)
  {
    Require(IsProcessInJob(process, job, out bool assigned), "IsProcessInJob");
    if (!assigned) throw new InvalidOperationException("payload is not in the Job");
    Require(OpenProcessToken(process, 0x0008, out SafeFileHandle token), "OpenProcessToken");
    using (token)
    {
      Require(GetTokenInformation(token, 29, out uint isAppContainer, 4, out _), "TokenIsAppContainer");
      if (!restrictToken)
      {
        // Job-only mode: the payload must NOT be confined by an AppContainer and
        // must not have gained rights it did not have — it runs as the caller.
        if (isAppContainer != 0)
          throw new InvalidOperationException("job-only payload unexpectedly ran inside an AppContainer");
        SecurityIdentifier caller = WindowsIdentity.GetCurrent().User!;
        GetTokenInformation(token, 1, IntPtr.Zero, 0, out uint userSize);
        if (userSize == 0) throw new InvalidOperationException("could not size TokenUser");
        nint userBuffer = Marshal.AllocHGlobal(checked((int)userSize));
        try
        {
          Require(GetTokenInformation(token, 1, userBuffer, userSize, out _), "TokenUser");
          IntPtr userSid = Marshal.ReadIntPtr(userBuffer);
          if (!new SecurityIdentifier(userSid).Equals(caller))
            throw new InvalidOperationException("job-only payload does not run as the launching user");
        }
        finally { Marshal.FreeHGlobal(userBuffer); }
        return;
      }
      if (isAppContainer != 1)
        throw new InvalidOperationException("payload token is not an AppContainer token");
      // The AppContainer SID itself (a single PSID).
      if (!QueryToken(token, 31, (p, _) => new SecurityIdentifier(Marshal.ReadIntPtr(p)).Equals(expected)))
        throw new InvalidOperationException("payload token is not the expected AppContainer token");
      // Compare the payload's capability set item by item. A token that merely
      // "has some capabilities" is not the same as one that carries exactly the
      // capabilities this purpose asked for, so presence alone is not accepted.
      var observed = new HashSet<string>(ReadCapabilitySids(token), StringComparer.OrdinalIgnoreCase);
      var expectedSet = new HashSet<string>(expectedCapabilitySids, StringComparer.OrdinalIgnoreCase);
      if (!observed.SetEquals(expectedSet))
        throw new InvalidOperationException(
          $"payload token capabilities do not match this purpose: expected [{string.Join(", ", expectedSet)}], observed [{string.Join(", ", observed)}]");
    }
  }

  /// <summary>
  /// Reads the capability SIDs a token actually carries. TOKEN_CAPABILITIES is a
  /// DWORD count followed by an array of SID_AND_ATTRIBUTES; on x64 the array is
  /// pointer-aligned, so an entry is 16 bytes and starts at offset 8. A buffer
  /// that does not fit that layout is refused rather than treated as a match.
  /// </summary>
  private static List<string> ReadCapabilitySids(SafeFileHandle token)
  {
    var sids = new List<string>();
    QueryToken(token, 30, (buffer, length) =>
    {
      int count = Marshal.ReadInt32(buffer);
      if (count < 0 || count > 128)
        throw new InvalidOperationException("payload capability list is unreadable");
      int entrySize = Marshal.SizeOf<SidAndAttributes>();
      long required = 8L + (long)count * entrySize;
      if (length < required)
        throw new InvalidOperationException("payload capability list is truncated");
      nint arrayStart = buffer + 8;
      for (int i = 0; i < count; i++)
      {
        IntPtr sidPointer = Marshal.ReadIntPtr(arrayStart, i * entrySize);
        if (sidPointer == IntPtr.Zero)
          throw new InvalidOperationException("payload capability entry has no SID");
        sids.Add(new SecurityIdentifier(sidPointer).Value);
      }
      return true;
    });
    return sids;
  }

  private static bool QueryToken(SafeFileHandle token, int kind, Func<nint, uint, bool> predicate)
  {
    if (GetTokenInformation(token, kind, 0, 0, out uint length) || Marshal.GetLastWin32Error() != 122 || length == 0)
      throw new InvalidOperationException($"Could not size token information class {kind}");
    nint buffer = Marshal.AllocHGlobal(checked((nint)length));
    try
    {
      Require(GetTokenInformation(token, kind, buffer, length, out _), $"GetTokenInformation({kind})");
      return predicate(buffer, length);
    }
    finally { Marshal.FreeHGlobal(buffer); }
  }

  private static string StageExecutable(RunRequest request, bool jobOnly = false)
  {
    string source = Path.GetFullPath(request.Executable);
    string hash = ConfigLoader.Sha256(source);
    string directory = Path.Combine(request.Config.AuditDir, "runtime", hash[..12]);
    Directory.CreateDirectory(directory);
    foreach (string file in Directory.EnumerateFiles(Path.GetDirectoryName(source)!))
      File.Copy(file, Path.Combine(directory, Path.GetFileName(file)), overwrite: true);
    string target = Path.Combine(directory, Path.GetFileName(source));
    if (!File.Exists(target) || ConfigLoader.Sha256(target) != hash) throw new InvalidOperationException("staged executable hash mismatch");
    if (!jobOnly)
    {
      var acl = new DirectoryInfo(directory).GetAccessControl();
      acl.AddAccessRule(new FileSystemAccessRule(request.ProfileSid, FileSystemRights.ReadAndExecute,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      new DirectoryInfo(directory).SetAccessControl(acl);
    }
    return target;
  }

  private static void GrantTraverseOn(string? path, SecurityIdentifier sid)
  {
    if (string.IsNullOrWhiteSpace(path)) return;
    var directory = new DirectoryInfo(Path.GetFullPath(path));
    if (!directory.Exists) return;
    var acl = directory.GetAccessControl();
    acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.Traverse, AccessControlType.Allow));
    directory.SetAccessControl(acl);
  }

  /// <summary>
  /// Grants the launch profile write access to exactly one work directory and
  /// removes that grant again before the launcher exits. The gate is keyed on
  /// the profile SID, not on the work directory: one unreleased grant blocks
  /// every later launch of that profile, so switching to another directory,
  /// config file or audit directory cannot bypass it. A lease file serialises
  /// "check records" and "register a new grant" across processes. Records are
  /// only cleared by a verified ACE removal; a dead payload, a closed exit
  /// receipt or a vanished PID never counts as proof that the ACL is gone.
  /// </summary>
  private sealed class WorkDirectoryGrant : IDisposable
  {
    private const string RecordPattern = "*.json";
    private const string LeaseName = "lease.lock";

    private static readonly JsonSerializerOptions RecordJson = new()
    {
      WriteIndented = true,
      PropertyNameCaseInsensitive = true,
    };

    private readonly DirectoryInfo directory;
    private readonly SecurityIdentifier sid;
    private readonly string recordPath;
    private readonly FileSystemAccessRule rule;
    private readonly FileStream lease;
    private bool disposed;

    internal WorkDirectoryGrant(string path, SecurityIdentifier sid, string auditDir, string launchId)
    {
      directory = new DirectoryInfo(Path.GetFullPath(path));
      this.sid = sid;
      rule = new FileSystemAccessRule(sid, FileSystemRights.Modify,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow);

      if (!GrantLedger.IsRegistered(sid))
      {
        throw new InvalidOperationException(
          $"profile {sid.Value} predates this launcher build; its earlier grants cannot be enumerated, " +
          "so this launch is refused. Install a new -Version (new profile) or clean up manually.");
      }
      string profileDir = GrantLedger.Directory(sid);
      Directory.CreateDirectory(profileDir);
      Harden(profileDir);
      lease = AcquireLease(profileDir);
      recordPath = Path.Combine(profileDir, ConfigLoader.Sha256Text(directory.FullName) + ".json");

      try
      {
        RefuseUnreleasedRecords(profileDir);
        RefuseLegacyRecords(auditDir);
        if (AclPolicy.HasWrite(directory.GetAccessControl(), sid))
        {
          throw new InvalidOperationException(
            $"work directory already grants write access to the launch profile: {directory.FullName}");
        }

        File.WriteAllText(recordPath, JsonSerializer.Serialize(new
        {
          schemaVersion = 1,
          workDirectory = directory.FullName,
          profileSid = sid.Value,
          launchId,
          pid = Environment.ProcessId,
          addedAt = DateTimeOffset.UtcNow,
        }, RecordJson));

        var acl = directory.GetAccessControl();
        acl.AddAccessRule(rule);
        directory.SetAccessControl(acl);
        LabelLow(directory);
        if (!AclPolicy.HasWrite(directory.GetAccessControl(), sid))
          throw new InvalidOperationException("work-directory grant did not take effect");
      }
      catch
      {
        try { Release(); } catch { /* the record and lease must survive a failed release */ }
        throw;
      }
    }

    /// <summary>Removes only the ACE added by this launch and proves it is gone.</summary>
    public void Dispose()
    {
      if (disposed) return;
      disposed = true;
      Release();
    }

    private static FileStream AcquireLease(string profileDir)
    {
      string leasePath = Path.Combine(profileDir, LeaseName);
      try
      {
        return new FileStream(leasePath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
      }
      catch (IOException error)
      {
        throw new InvalidOperationException(
          $"another launch for this profile is in progress ({leasePath}); refusing to start", error);
      }
    }

    /// <summary>Only the launching user, SYSTEM and Administrators may edit the ledger.</summary>
    private static void Harden(string profileDir)
    {
      var security = new DirectorySecurity();
      security.SetAccessRuleProtection(true, false);
      var current = WindowsIdentity.GetCurrent().User!;
      foreach (SecurityIdentifier principal in new[] { current, new SecurityIdentifier("S-1-5-18"), new SecurityIdentifier("S-1-5-32-544") })
      {
        security.AddAccessRule(new FileSystemAccessRule(principal, FileSystemRights.FullControl,
          InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      }
      new DirectoryInfo(profileDir).SetAccessControl(security);
    }

    /// <summary>Any record for this SID blocks the launch; unreadable state also blocks.</summary>
    private void RefuseUnreleasedRecords(string profileDir)
    {
      string[] records;
      try
      {
        records = Directory.GetFiles(profileDir, RecordPattern);
      }
      catch (Exception error)
      {
        throw new InvalidOperationException($"cannot read the profile grant ledger in {profileDir}: {error.Message}", error);
      }
      if (records.Length == 0) return;

      var details = new List<string>();
      foreach (string file in records)
      {
        string text;
        try { text = File.ReadAllText(file); }
        catch (Exception error)
        {
          throw new InvalidOperationException($"cannot read the profile grant record {file}: {error.Message}", error);
        }
        GrantRecord? record;
        try { record = JsonSerializer.Deserialize<GrantRecord>(text, RecordJson); }
        catch (Exception error)
        {
          throw new InvalidOperationException($"cannot parse the profile grant record {file}: {error.Message}", error);
        }
        if (record is null) throw new InvalidOperationException($"profile grant record is empty: {file}");
        details.Add($"{file} (workDirectory={record.WorkDirectory}, launchId={record.LaunchId}, pid={record.Pid})");
      }
      throw new InvalidOperationException(
        "an earlier launch for this profile never released its work-directory grant: " +
        string.Join("; ", details) +
        "; every launch for this profile is refused until those ACEs are removed and the records deleted");
    }

    /// <summary>Grants recorded by the previous build lived beside the audit dir.</summary>
    private void RefuseLegacyRecords(string auditDir)
    {
      string legacyDir = Path.Combine(auditDir, "grants");
      if (!Directory.Exists(legacyDir)) return;
      string[] records;
      try { records = Directory.GetFiles(legacyDir, RecordPattern); }
      catch (Exception error)
      {
        throw new InvalidOperationException($"cannot read the legacy grant records in {legacyDir}: {error.Message}", error);
      }
      foreach (string file in records)
      {
        GrantRecord? record;
        try { record = JsonSerializer.Deserialize<GrantRecord>(File.ReadAllText(file), RecordJson); }
        catch { continue; }
        if (record is null || !string.Equals(record.ProfileSid, sid.Value, StringComparison.OrdinalIgnoreCase)) continue;
        throw new InvalidOperationException(
          $"a legacy grant record for this profile is still present: {file} " +
          $"(workDirectory={record.WorkDirectory}); remove that ACE and the record before starting");
      }
    }

    private void Release()
    {
      try
      {
        var acl = directory.GetAccessControl();
        acl.RemoveAccessRule(rule);
        directory.SetAccessControl(acl);
        if (AclPolicy.HasWrite(directory.GetAccessControl(), sid))
          throw new InvalidOperationException($"work-directory grant is still effective: {directory.FullName}");
        File.Delete(recordPath);
      }
      catch (Exception error)
      {
        // Keep the record: the gate must refuse rather than treat an unverified
        // cleanup as isolation.
        throw new InvalidOperationException(
          $"failed to release the work-directory grant for {directory.FullName}: {error.Message}", error);
      }
      finally
      {
        lease.Dispose();
      }
    }

    private static void LabelLow(DirectoryInfo target)
    {
      string icacls = Path.Combine(Environment.SystemDirectory, "icacls.exe");
      // The launcher's own stdio pipes may already be dead (the host died);
      // icacls must inherit fresh pipes, not the broken ones.
      using var process = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(icacls)
      {
        UseShellExecute = false,
        CreateNoWindow = true,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        ArgumentList = { target.FullName, "/setintegritylevel", "(OI)(CI)L", "/T", "/Q" },
      }) ?? throw new InvalidOperationException("Could not start icacls");
      // No short cap here: on a large tree the walk can take longer than any
      // fixed timeout, and an abort here would leave the launch without a claim
      // receipt, which recovery would misread as "never started".
      process.WaitForExit();
      if (process.ExitCode != 0) throw new InvalidOperationException("icacls failed to set the low integrity label");
    }

    private sealed record GrantRecord(string? WorkDirectory, string? ProfileSid, string? LaunchId, int Pid);
  }

  private sealed class CheckStdio : IDisposable
  {
    private readonly SafeFileHandle input;
    private readonly SafeFileHandle output;
    private readonly SafeFileHandle error;
    internal CheckStdio()
    {
      var inherit = new SecurityAttributes { Size = (uint)sizeof(SecurityAttributes), Inherit = 1 };
      Require(CreatePipe(out input, out SafeFileHandle writer, ref inherit, 0), "CreatePipe(stdin)");
      writer.Dispose();
      output = DuplicateStandardWriter(-11);
      try { error = DuplicateStandardWriter(-12); }
      catch { output.Dispose(); throw; }
    }
    internal nint InputHandle => input.DangerousGetHandle();
    internal nint OutputHandle => output.DangerousGetHandle();
    internal nint ErrorHandle => error.DangerousGetHandle();
    public void Dispose() { error.Dispose(); output.Dispose(); input.Dispose(); }
  }

  private static SafeFileHandle DuplicateStandardWriter(int stream)
  {
    nint process = GetCurrentProcess();
    nint handle = GetStdHandle(stream);
    if (GetFileType(handle) != 3) throw new InvalidOperationException("launcher stdout/stderr must be pipes");
    Require(DuplicateHandle(process, handle, process, out SafeFileHandle duplicate, 0, true, 2), "DuplicateHandle(stdio)");
    return duplicate;
  }

  /// <summary>
  /// Records that the launcher refused to create a payload because the host that
  /// asked for it is gone. Nothing ran, so this is a closed receipt with zero
  /// active processes; a later recovery can treat it as confirmed exit.
  /// </summary>
  internal static void WriteHostGoneReceipt(RunRequest request) =>
    WriteReceipt(request, "closed", null, 0, "host-gone", 0);

  private static void WriteReceipt(RunRequest request, string stage, uint? pid, int? exitCode, string? disposition, uint activeProcesses = 0)
  {
    string path = Path.Combine(request.Config.AuditDir, $"{request.LaunchId}.receipt.json");
    string temporary = path + ".tmp";
    var record = new
    {
      schemaVersion = 1,
      launchId = request.LaunchId,
      stage,
      confirmed = stage == "closed" && activeProcesses == 0,
      activeProcesses,
      pid,
      exitCode,
      disposition,
      purpose = request.Purpose,
      profileSid = request.ProfileSid.Value,
      launcherSha256 = ConfigLoader.LauncherIdentity(request.LauncherPath),
      configSha256 = ConfigLoader.Sha256(request.ConfigPath),
      cwd = request.WorkingDirectory,
      generatedAt = DateTimeOffset.UtcNow.ToString("o"),
    };
    var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(record, new JsonSerializerOptions { WriteIndented = true }));
    using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
    {
      stream.Write(bytes);
      stream.Flush(flushToDisk: true);
    }
    File.Move(temporary, path, overwrite: true);
  }

  private static void WriteAudit(RunRequest request, RunResult result, string command)
  {
    var record = new
    {
      schemaVersion = 1,
      status = result.Status,
      purpose = request.Purpose,
      executable = request.Executable,
      commandLine = command,
      cwd = request.WorkingDirectory,
      exitCode = result.ExitCode,
      timedOut = result.TimedOut,
      durationMs = result.DurationMs,
      activeProcesses = result.ActiveProcesses,
      profileSid = request.ProfileSid.Value,
      launcherSha256 = ConfigLoader.LauncherIdentity(request.LauncherPath),
      configSha256 = ConfigLoader.Sha256(request.ConfigPath),
      generatedAt = DateTimeOffset.UtcNow.ToString("o"),
    };
    var json = JsonSerializer.Serialize(record, new JsonSerializerOptions { WriteIndented = true });
    using var stream = new FileStream(request.AuditPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
    var bytes = Encoding.UTF8.GetBytes(json);
    stream.Write(bytes);
    stream.Flush(flushToDisk: true);
  }

  private static void Require(bool ok, string operation)
  {
    if (!ok)
    {
      int code = Marshal.GetLastWin32Error();
      throw new Win32Exception(code, $"{operation}: {new Win32Exception(code).Message} ({code})");
    }
  }

  [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes { public uint Size; public nint Descriptor; public int Inherit; }
  [StructLayout(LayoutKind.Sequential)] private struct SecurityCapabilities { public nint AppContainerSid, Capabilities; public uint Count, Reserved; }

  [StructLayout(LayoutKind.Sequential)] private struct SidAndAttributes { public nint Sid; public uint Attributes; }

  private const uint GroupEnabled = 0x00000004;
  [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Info; public nint Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfo
  {
    public uint Size; public nint Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XCount, YCount, FillAttribute, Flags;
    public ushort ShowWindow, ReservedSize;
    public nint Reserved2, StdIn, StdOut, StdErr;
  }
  [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public nint Process, Thread; public uint Pid, Tid; }
  [StructLayout(LayoutKind.Sequential)]
  private struct JobAccounting
  {
    public long TotalUserTime, TotalKernelTime, PeriodTotalUserTime, PeriodTotalKernelTime;
    public uint PageFaultCount, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct BasicJobLimits
  {
    public long ProcessUserTimeLimit, JobUserTimeLimit; public uint Flags;
    public nuint MinWorkingSetSize, MaxWorkingSetSize; public uint ActiveProcessLimit;
    public nuint Affinity; public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct ExtendedJobLimits
  {
    public BasicJobLimits Basic;
    public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    public nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(SafeFileHandle process, uint access, out SafeFileHandle token);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(SafeFileHandle token, int kind, nint buffer, uint size, out uint returned);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(SafeFileHandle token, int kind, out uint value, uint size, out uint returned);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] private static extern SafeFileHandle CreateJobObjectW(nint attributes, string? name);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedJobLimits limits, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool assigned);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(nint list, int count, int flags, ref nuint size);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(nint list, uint flags, nuint attribute, nint value, nuint size, nint prev, nint returned);
  [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(nint list);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  private static extern bool CreateProcessW(string application, StringBuilder command, nint processAttributes, nint threadAttributes,
    bool inherit, uint flags, nint env, string directory, ref StartupInfoEx startup, out ProcessInfo result);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(SafeFileHandle thread);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(SafeFileHandle job, int informationClass, out JobAccounting information, uint length, nint returnedLength);
  [DllImport("kernel32.dll")] private static extern nint GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref SecurityAttributes attributes, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern nint GetStdHandle(int stream);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint GetFileType(nint handle);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool DuplicateHandle(nint srcProcess, nint srcHandle, nint destProcess, out SafeFileHandle destHandle, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(SafeFileHandle process, uint code);
}

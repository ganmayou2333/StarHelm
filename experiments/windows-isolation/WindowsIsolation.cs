using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Standalone experiment only. The caller supplies a known probe, never a task command.
internal static unsafe class WindowsIsolation
{
    private const nuint SecurityCapabilitiesAttribute = 0x00020009;
    private const nuint JobListAttribute = 0x0002000D;

    internal sealed class Profile : IDisposable
    {
        internal string Name { get; } = "StarHelmProbe-" + Guid.NewGuid().ToString("N");
        internal SecurityIdentifier Sid { get; }
        private bool disposed;

        internal Profile()
        {
            Marshal.ThrowExceptionForHR(CreateAppContainerProfile(Name, Name, "StarHelm smoke test", 0, 0, out nint sid));
            try { Sid = new SecurityIdentifier(sid); }
            finally { FreeSid(sid); }
        }

        internal string LocalFolder()
        {
            Marshal.ThrowExceptionForHR(GetAppContainerFolderPath(Sid.Value, out nint path));
            try { return Marshal.PtrToStringUni(path) ?? throw new InvalidOperationException("No AppContainer folder path"); }
            finally { Marshal.FreeCoTaskMem(path); }
        }

        public void Dispose()
        {
            if (disposed) return;
            Marshal.ThrowExceptionForHR(DeleteAppContainerProfile(Name));
            disposed = true;
        }
    }

    internal static uint RunProbe(SecurityIdentifier sid, string mode, int port, System.Net.IPEndPoint address)
    {
        string exe = Environment.ProcessPath ?? throw new InvalidOperationException("Missing probe executable");
        string work = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "work"));
        // Only these harness-controlled arguments may reach CreateProcessW.
        var command = new StringBuilder($"\"{exe}\" probe {mode} {port} {address}");
        // LOCALAPPDATA is needed at process creation on the tested host. Windows supplies
        // profile-specific TEMP/TMP for the AppContainer; the harness verifies the result.
        string environment = $"DOTNET_EnableDiagnostics=0\0LOCALAPPDATA={Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)}\0SystemRoot={Environment.GetFolderPath(Environment.SpecialFolder.Windows)}\0\0";
        using var job = NewJob();
        // The launcher itself owns the only Job handle; nothing is inherited.
        nint jobValue = mode == "reject" ? 0 : job.DangerousGetHandle();
        byte[] sidBytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(sidBytes, 0);
        fixed (byte* sidPointer = sidBytes)
        {
            var caps = new SecurityCapabilities { AppContainerSid = (nint)sidPointer };
            return CreateAndWait(exe, command, work, environment, job, &jobValue, &caps);
        }
    }

    private static uint CreateAndWait(string exe, StringBuilder command, string work, string environment,
        SafeFileHandle job, nint* jobValue, SecurityCapabilities* caps)
    {
        nuint size = 0;
        if (InitializeProcThreadAttributeList(0, 2, 0, ref size) || Marshal.GetLastWin32Error() != 122 || size == 0)
            throw new InvalidOperationException("Could not size process attributes");
        nint list = Marshal.AllocHGlobal(checked((nint)size));
        try
        {
            Require(InitializeProcThreadAttributeList(list, 2, 0, ref size), "InitializeProcThreadAttributeList");
            try
            {
                Require(UpdateProcThreadAttribute(list, 0, SecurityCapabilitiesAttribute, (nint)caps, (nuint)sizeof(SecurityCapabilities), 0, 0),
                    "SECURITY_CAPABILITIES");
                // JOB_LIST puts even the suspended primary process in the Job at creation time.
                Require(UpdateProcThreadAttribute(list, 0, JobListAttribute, (nint)jobValue, (nuint)sizeof(nint), 0, 0), "JOB_LIST");
                var startup = new StartupInfoEx { Info = new StartupInfo { Size = (uint)sizeof(StartupInfoEx) }, Attributes = list };
                const uint flags = 0x00000004 /* CREATE_SUSPENDED */ | 0x00000400 /* CREATE_UNICODE_ENVIRONMENT */ |
                    0x00080000 /* EXTENDED_STARTUPINFO_PRESENT */ | 0x08000000 /* CREATE_NO_WINDOW */;
                ProcessInfo info;
                fixed (char* env = environment)
                {
                    bool created = CreateProcessW(exe, command, 0, 0, false, flags, (nint)env, work, ref startup, out info);
                    if (!created && *jobValue == 0 && Marshal.GetLastWin32Error() is 6 or 87) return 124;
                    Require(created, "CreateProcessW");
                }
                using var process = new SafeFileHandle(info.Process, ownsHandle: true);
                using var thread = new SafeFileHandle(info.Thread, ownsHandle: true);
                bool resumed = false;
                try
                {
                    VerifyBeforeResume(process, job, caps->AppContainerSid);
                    Require(ResumeThread(thread) == 1, "ResumeThread");
                    resumed = true;
                    uint wait = WaitForSingleObject(process, 15_000);
                    if (wait == 258) throw new TimeoutException("Probe did not exit before launcher deadline");
                    Require(wait == 0, "WaitForSingleObject");
                    Require(GetExitCodeProcess(process, out uint exitCode), "GetExitCodeProcess");
                    return exitCode;
                }
                finally
                {
                    if (!resumed)
                        Require(TerminateProcess(process, 1), "TerminateProcess (rejected suspended probe)");
                }
            }
            finally { DeleteProcThreadAttributeList(list); }
        }
        finally { Marshal.FreeHGlobal(list); }
    }

    private static void VerifyBeforeResume(SafeFileHandle process, SafeFileHandle job, nint expectedSid)
    {
        Require(IsProcessInJob(process, job, out bool assigned), "IsProcessInJob");
        if (!assigned) throw new InvalidOperationException("Suspended probe is not in the requested Job");
        Require(OpenProcessToken(process, 0x0008 /* TOKEN_QUERY */, out SafeFileHandle token), "OpenProcessToken");
        using (token)
        {
            Require(GetTokenInformation(token, 29 /* TokenIsAppContainer */, out uint isAppContainer, 4, out _), "TokenIsAppContainer");
            if (isAppContainer != 1 || !QueryToken(token, 31 /* TokenAppContainerSid */, p => EqualSid(Marshal.ReadIntPtr(p), expectedSid)) ||
                !QueryToken(token, 30 /* TokenCapabilities */, p => Marshal.ReadInt32(p) == 0))
                throw new InvalidOperationException("Suspended probe does not have the expected capability-free AppContainer token");
        }
    }

    private static bool QueryToken(SafeFileHandle token, int kind, Func<nint, bool> predicate)
    {
        if (GetTokenInformation(token, kind, 0, 0, out uint length) || Marshal.GetLastWin32Error() != 122 || length == 0)
            throw new InvalidOperationException($"Could not size token information class {kind}");
        nint buffer = Marshal.AllocHGlobal(checked((nint)length));
        try
        {
            Require(GetTokenInformation(token, kind, buffer, length, out _), $"GetTokenInformation({kind})");
            return predicate(buffer);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static SafeFileHandle NewJob()
    {
        SafeFileHandle job = CreateJobObjectW(0, null);
        try
        {
            Require(!job.IsInvalid, "CreateJobObjectW");
            // No BREAKAWAY_OK or SILENT_BREAKAWAY_OK flags.
            var limits = new ExtendedJobLimits { Basic = new BasicJobLimits { Flags = 0x00002000 /* KILL_ON_JOB_CLOSE */ } };
            Require(SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, ref limits, (uint)sizeof(ExtendedJobLimits)),
                "SetInformationJobObject");
            return job;
        }
        catch { job.Dispose(); throw; }
    }

    private static void Require(bool ok, string operation)
    {
        if (!ok)
        {
            int code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, $"{operation}: {new Win32Exception(code).Message} ({code})");
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities { public nint AppContainerSid, Capabilities; public uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx { public StartupInfo Info; public nint Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public nint Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, FillAttribute, Flags;
        public ushort ShowWindow, ReservedSize;
        public nint Reserved2, StdIn, StdOut, StdErr;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public nint Process, Thread; public uint Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicJobLimits
    {
        public long ProcessUserTimeLimit, JobUserTimeLimit;
        public uint Flags;
        public nuint MinWorkingSetSize, MaxWorkingSetSize;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedJobLimits
    {
        public BasicJobLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int CreateAppContainerProfile(string name, string displayName, string description, nint caps, uint count, out nint sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetAppContainerFolderPath(string sid, out nint path);
    [DllImport("advapi32.dll")]
    private static extern nint FreeSid(nint sid);
    [DllImport("advapi32.dll")]
    private static extern bool EqualSid(nint a, nint b);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeFileHandle process, uint access, out SafeFileHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeFileHandle token, int kind, nint buffer, uint size, out uint returned);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeFileHandle token, int kind, out uint value, uint size, out uint returned);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(nint attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedJobLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool assigned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(nint list, int count, int flags, ref nuint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(nint list, uint flags, nuint attribute, nint value, nuint size, nint prev, nint returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(nint list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, nint processAttributes, nint threadAttributes,
        bool inherit, uint flags, nint env, string directory, ref StartupInfoEx startup, out ProcessInfo result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeFileHandle process, uint code);
}

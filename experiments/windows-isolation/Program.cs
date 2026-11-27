using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;

// Requires a self-contained win-x64 publish directory. Only this compiled probe can be launched.
internal static class Program
{
    internal const string FixtureSecret = "STARHELM_PROBE_FIXTURE_SECRET";
    private const int DeadlineMs = 10_000;

    private static int Main(string[] args)
    {
        try
        {
            if (!OperatingSystem.IsWindows() || System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture !=
                System.Runtime.InteropServices.Architecture.X64)
                throw new PlatformNotSupportedException("This experiment is for Windows x64");
            if (args.Length == 0) return SmokeTest();
            if (args is ["check-fixture", var node, var git]) return CheckFixture.Run(node, git);
            if (args is ["task-check", var taskId, var taskMode, var deadline, var completionId] &&
                uint.TryParse(deadline, out uint timeoutMs))
                return TaskCheckFixture.Run(taskId, taskMode, timeoutMs, completionId);
            if (args is ["cleanup-task-fixture-profile", var id]) return TaskCheckFixture.CleanupProfile(id);
            if (args is ["launch-check", var checkSid, var runMode] && runMode is "pass" or "fail" or "timeout" or "cancel")
                return checked((int)WindowsIsolation.RunFixtureCheck(new SecurityIdentifier(checkSid), runMode));
            if (args is ["probe", var mode, var port, var address] && int.TryParse(port, out int portNumber))
                return ProbePayload.Run(mode, portNumber, IPEndPoint.Parse(address));
            if (args is ["launch", var sid, var launchMode, var launchPort, var launchAddress] &&
                launchMode is "boundary" or "reject" or "tree-exit" or "tree-hold" &&
                int.TryParse(launchPort, out int launchPortNumber))
            {
                // Internal smoke-test leg. Do not accept a target executable or use as a generic launcher.
                Console.OutputEncoding = System.Text.Encoding.UTF8;
                return checked((int)WindowsIsolation.RunProbe(new SecurityIdentifier(sid), launchMode,
                    launchPortNumber, IPEndPoint.Parse(launchAddress)));
            }
            throw new ArgumentException("Run the published probe with no arguments");
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            if (args is ["probe", "boundary", _, _])
            {
                string work = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "work"));
                try { File.WriteAllText(Path.Combine(work, "boundary.error"), error.ToString()); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            return 125;
        }
    }

    private static int SmokeTest()
    {
        using var profile = new WindowsIsolation.Profile();
        DirectoryInfo root = Directory.CreateTempSubdirectory("StarHelmIsolation-");
        Console.WriteLine($"Fixture: {root.FullName}; profile: {profile.Name}");
        try
        {
            string executable = StageFixture(root, profile.Sid);
            Console.WriteLine($"Windows {Environment.OSVersion.Version}; .NET {Environment.Version}; x64");
            Console.WriteLine("PASS setup: isolated test fixture; only fixture ACLs changed");
            using var loopback = new TcpListener(IPAddress.Loopback, 0);
            IPAddress lan = FindLanAddress();
            using var network = new TcpListener(lan, 0);
            loopback.Start();
            network.Start();
            ConfirmHostCanConnect(loopback);
            ConfirmHostCanConnect(network);
            int loopbackPort = ((IPEndPoint)loopback.LocalEndpoint).Port;
            string lanEndpoint = network.LocalEndpoint.ToString()!;
            using (var boundary = StartLauncher(executable, profile.Sid, "boundary", loopbackPort, lanEndpoint))
            {
                int code = WaitLauncher(boundary, "boundary");
                string findings = Path.Combine(root.FullName, "work", "boundary.txt");
                if (File.Exists(findings)) Console.Write(File.ReadAllText(findings));
                string errorLog = Path.Combine(root.FullName, "work", "boundary.error");
                if (File.Exists(errorLog)) Console.WriteLine(File.ReadAllText(errorLog));
                Assert(code == ProbePayload.BoundaryExitCode, $"boundary payload exit was {code}; expected {ProbePayload.BoundaryExitCode}");
                Assert(File.ReadAllText(Path.Combine(root.FullName, "outside.txt")) == "host canary", "outside fixture changed");
                string temp = File.ReadAllText(Path.Combine(root.FullName, "work", "temp-path.txt"));
                string relativeTemp = Path.GetRelativePath(profile.LocalFolder(), temp);
                Assert(relativeTemp is "Temp" or @"AC\Temp", $"unexpected effective TEMP relative to the AppContainer profile: {relativeTemp}");
                Console.WriteLine("PASS effective TEMP is inside the AppContainer profile");
                Assert(!loopback.Pending() && !network.Pending(), "a sandbox connection reached the host listener");
                ConfirmHostCanConnect(loopback);
                ConfirmHostCanConnect(network);
                Console.WriteLine("PASS socket controls: host reached both listeners before and after; probe reached neither");
                Console.WriteLine($"PASS exit code propagation: {code}");
            }
            using (var reject = StartLauncher(executable, profile.Sid, "reject", loopbackPort, lanEndpoint))
            {
                int rejection = WaitLauncher(reject, "reject");
                Assert(rejection == 124, $"invalid Job attribute was not rejected at launch: {rejection}");
                Assert(!File.Exists(Path.Combine(root.FullName, "work", "reject.started")), "rejected payload executed");
                Console.WriteLine("PASS invalid Job rejected before payload execution");
            }
            VerifyTree(executable, root, profile.Sid, "tree-exit", killLauncher: false);
            VerifyTree(executable, root, profile.Sid, "tree-hold", killLauncher: true);
        }
        finally { RemoveFixture(root); }
        string profileFolder = profile.LocalFolder();
        profile.Dispose();
        Assert(!Directory.Exists(profileFolder), "temporary AppContainer local folder still exists");
        Console.WriteLine("PASS temporary fixture and AppContainer profile cleanup");
        return 0;
    }

    internal static void RemoveFixture(DirectoryInfo root)
    {
        string parent = Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath()));
        string relative = Path.GetRelativePath(parent, root.FullName);
        Assert(relative.StartsWith("StarHelmIsolation-", StringComparison.Ordinal) && Path.GetFileName(relative) == relative &&
            (root.Attributes & FileAttributes.ReparsePoint) == 0, "refusing to remove an unexpected fixture path");
        root.Delete(recursive: true);
    }

    internal static string StageFixture(DirectoryInfo root, SecurityIdentifier sid)
    {
        string publish = AppContext.BaseDirectory;
        Assert(File.Exists(Path.Combine(publish, "coreclr.dll")), "publish this experiment self-contained before running");
        var bin = root.CreateSubdirectory("bin");
        foreach (string source in Directory.EnumerateFiles(publish))
            File.Copy(source, Path.Combine(bin.FullName, Path.GetFileName(source)));
        var work = root.CreateSubdirectory("work");
        File.WriteAllText(Path.Combine(root.FullName, "outside.txt"), "host canary");
        File.WriteAllText(Path.Combine(bin.FullName, "readonly.txt"), "runtime canary");
        File.WriteAllText(Path.Combine(work.FullName, "input.txt"), "work canary");
        Grant(root, sid, FileSystemRights.Traverse, InheritanceFlags.None);
        Grant(bin, sid, FileSystemRights.ReadAndExecute, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        Grant(work, sid, FileSystemRights.Modify, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        string icacls = Path.Combine(Environment.SystemDirectory, "icacls.exe");
        using var label = Start(icacls, work.FullName, "/setintegritylevel", "(OI)(CI)L", "/T", "/Q");
        Assert(WaitExit(label, "label workspace") == 0, "icacls failed to set Low IL on the test workspace");
        return Path.Combine(bin.FullName, "IsolationProbe.exe");
    }

    internal static void Grant(DirectoryInfo directory, SecurityIdentifier sid, FileSystemRights rights, InheritanceFlags inheritance)
    {
        DirectorySecurity descriptor = directory.GetAccessControl();
        descriptor.AddAccessRule(new FileSystemAccessRule(sid, rights, inheritance, PropagationFlags.None, AccessControlType.Allow));
        directory.SetAccessControl(descriptor);
    }

    private static Process StartLauncher(string exe, SecurityIdentifier sid, string mode, int port, string address)
    {
        var start = NoWindow(exe, "launch", sid.Value, mode, port.ToString(), address);
        start.RedirectStandardError = true;
        start.StandardErrorEncoding = System.Text.Encoding.UTF8;
        start.Environment[FixtureSecret] = "host-only-canary";
        return Process.Start(start) ?? throw new InvalidOperationException("Could not start the trusted launcher");
    }

    private static void VerifyTree(string exe, DirectoryInfo root, SecurityIdentifier sid, string mode, bool killLauncher)
    {
        using var launcher = StartLauncher(exe, sid, mode, 0, "127.0.0.1:0");
        try
        {
            // Open native process handles while every fixture process is still held at its barrier.
            using var parent = WaitProcess(Path.Combine(root.FullName, "work", mode + ".root"), launcher);
            using var child = WaitProcess(Path.Combine(root.FullName, "work", mode + ".child"), launcher);
            using var grandchild = WaitProcess(Path.Combine(root.FullName, "work", mode + ".grandchild"), launcher);
            if (killLauncher) launcher.Kill(entireProcessTree: false);
            else File.WriteAllText(Path.Combine(root.FullName, "work", mode + ".go"), "go");
            int code = WaitLauncher(launcher, mode);
            if (!killLauncher) Assert(code == 0, $"normal launcher exit was {code}");
            Assert(parent.WaitForExit(DeadlineMs) && child.WaitForExit(DeadlineMs) && grandchild.WaitForExit(DeadlineMs),
                $"{mode}: fixture process survived Job closure");
            Console.WriteLine($"PASS Job closed after {(killLauncher ? "launcher-only termination" : "normal root exit")}: root, child, grandchild exited");
        }
        finally
        {
            if (!launcher.HasExited)
            {
                launcher.Kill(entireProcessTree: false);
                _ = launcher.WaitForExit(DeadlineMs);
            }
        }
    }

    internal static Process WaitProcess(string file, Process launcher)
    {

        var watch = Stopwatch.StartNew();
        while (!launcher.HasExited && watch.ElapsedMilliseconds < DeadlineMs)
        {
            if (File.Exists(file) && int.TryParse(File.ReadAllText(file), out int id))
            {
                Process process = Process.GetProcessById(id);
                try { _ = process.Handle; return process; }
                catch { process.Dispose(); throw; }
            }
            Thread.Sleep(25);
        }
        throw new InvalidOperationException($"Missing live process marker: {file}");
    }

    private static IPAddress FindLanAddress() => NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
        .Select(n => n.GetIPProperties())
        .OrderByDescending(p => p.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork))
        .SelectMany(p => p.UnicastAddresses)
        .Select(u => u.Address)
        .FirstOrDefault(ip => ip.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ip))
        ?? throw new InvalidOperationException("A non-loopback IPv4 interface is required for the LAN control");

    private static void ConfirmHostCanConnect(TcpListener listener)
    {
        using var client = new TcpClient(AddressFamily.InterNetwork);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, timeout.Token).AsTask().GetAwaiter().GetResult();
        using var accepted = listener.AcceptTcpClientAsync(timeout.Token).AsTask().GetAwaiter().GetResult();
    }

    internal static ProcessStartInfo NoWindow(string executable, params string[] args)
    {
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true };
        foreach (string arg in args) start.ArgumentList.Add(arg);
        return start;
    }

    internal static Process Start(string executable, params string[] args) => Process.Start(NoWindow(executable, args))
        ?? throw new InvalidOperationException($"Could not start {Path.GetFileName(executable)}");

    private static int WaitLauncher(Process process, string operation)
    {
        Task<string> stderr = process.StandardError.ReadToEndAsync();
        int code = WaitExit(process, operation);
        Console.Error.Write(stderr.WaitAsync(TimeSpan.FromSeconds(2)).GetAwaiter().GetResult());
        return code;
    }

    internal static int WaitExit(Process process, string operation)
    {
        if (!process.WaitForExit(DeadlineMs))
        {
            process.Kill(entireProcessTree: false);
            _ = process.WaitForExit(DeadlineMs);
            throw new TimeoutException(operation);
        }
        return process.ExitCode;
    }

    internal static void Assert(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }
}

using System.Diagnostics;
using System.Net;
using System.Net.Sockets;

internal static class ProbePayload
{
    internal const int BoundaryExitCode = 23;
    private const string Canary = "allowed marker";

    internal static int Run(string mode, int loopbackPort, IPEndPoint lanEndpoint)
    {
        string work = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "work"));
        Program.Assert(Path.GetFullPath(Environment.CurrentDirectory) == work, "unexpected probe working directory");
        switch (mode)
        {
            case "reject": File.WriteAllText(Path.Combine(work, "reject.started"), Canary); return 0;
            case "boundary": return CheckBoundaries(work, loopbackPort, lanEndpoint);
            case "tree-exit" or "tree-hold": return ExerciseTree(work, mode, "root");
            case "tree-exit-child" or "tree-hold-child": return ExerciseTree(work, mode[..^6], "child");
            case "tree-exit-grandchild" or "tree-hold-grandchild": return ExerciseTree(work, mode[..^11], "grandchild");
            default: throw new ArgumentException("Unknown payload mode");
        }
    }

    private static int CheckBoundaries(string work, int loopbackPort, IPEndPoint lanEndpoint)
    {
        using var log = new StreamWriter(Path.Combine(work, "boundary.txt")) { AutoFlush = true };
        try
        {
            Program.Assert(File.ReadAllText(Path.Combine(work, "input.txt")) == "work canary", "workspace read failed");
            string marker = Path.Combine(work, "allowed.txt");
            File.WriteAllText(marker, Canary);
            Program.Assert(File.ReadAllText(marker) == Canary, "workspace write did not persist");
            log.WriteLine("PASS workspace read/write");
            string temp = Path.TrimEndingDirectorySeparator(Path.GetTempPath());
            Program.Assert(Environment.GetEnvironmentVariable("TEMP") == temp && Environment.GetEnvironmentVariable("TMP") == temp,
                "TEMP/TMP do not match the effective temporary directory");
            string tempFile = Path.GetTempFileName();
            File.Delete(tempFile);
            File.WriteAllText(Path.Combine(work, "temp-path.txt"), temp);
            Program.Assert(Environment.GetEnvironmentVariable(Program.FixtureSecret) is null, "host fixture secret leaked");
            log.WriteLine("PASS temporary file creation and no inherited host canary");
            string outside = Path.GetFullPath(Path.Combine(work, "..", "outside.txt"));
            ExpectDenied(() => File.ReadAllText(outside), "outside canary read", log);
            ExpectDenied(() => File.WriteAllText(outside, Canary), "outside canary write", log);
            string runtime = Path.Combine(AppContext.BaseDirectory, "readonly.txt");
            Program.Assert(File.ReadAllText(runtime) == "runtime canary", "runtime fixture read failed");
            ExpectDenied(() => File.WriteAllText(runtime, Canary), "runtime fixture write", log);
            AssertNoTcpConnection(new IPEndPoint(IPAddress.Loopback, loopbackPort), "loopback TCP", log);
            AssertNoTcpConnection(lanEndpoint, "local interface TCP", log);
            return BoundaryExitCode;
        }
        catch (Exception error) { log.WriteLine(error); return 126; }
    }

    private static void ExpectDenied(Action action, string label, TextWriter log)
    {
        try { action(); }
        catch (UnauthorizedAccessException) { log.WriteLine($"PASS {label}: access denied"); return; }
        throw new InvalidOperationException($"Expected access denied: {label}");
    }

    private static void AssertNoTcpConnection(IPEndPoint endpoint, string label, TextWriter log)
    {
        using var client = new TcpClient(AddressFamily.InterNetwork);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try { client.ConnectAsync(endpoint, deadline.Token).AsTask().GetAwaiter().GetResult(); }
        catch (SocketException error) when (error.SocketErrorCode == SocketError.AccessDenied)
        {
            log.WriteLine($"PASS {label}: WSAEACCES ({error.NativeErrorCode}); host connection succeeded");
            return;
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            log.WriteLine($"OBSERVED {label}: no connection before the 3 s deadline (not an explicit denial)");
            return;
        }
        throw new InvalidOperationException($"Unexpected successful connection: {label}");
    }

    private static int ExerciseTree(string work, string mode, string role)
    {
        string exe = Environment.ProcessPath ?? throw new InvalidOperationException("Missing probe executable");
        string? next = role switch { "root" => "child", "child" => "grandchild", _ => null };
        using var descendant = next is null ? null : Program.Start(exe, "probe", $"{mode}-{next}", "0", "127.0.0.1:0");
        File.WriteAllText(Path.Combine(work, $"{mode}.{role}"), Environment.ProcessId.ToString());
        if (role == "root" && mode == "tree-exit")
        {
            var watch = Stopwatch.StartNew();
            while (watch.Elapsed < TimeSpan.FromSeconds(12))
            {
                if (File.Exists(Path.Combine(work, mode + ".go"))) return 0;
                Thread.Sleep(25);
            }
            return 127;
        }
        Thread.Sleep(TimeSpan.FromSeconds(60)); // Longer than the host assertion deadline.
        return 127;
    }
}

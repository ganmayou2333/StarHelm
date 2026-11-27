using System.Security.AccessControl;
using System.Text.Json;
using System.Text.RegularExpressions;

// An integration-test transport, not a service and not an arbitrary command runner.
internal static class TaskCheckFixture
{
    private static bool ValidId(string id) => Regex.IsMatch(id, @"\A[a-f0-9]{32}\z");

    internal static int Run(string taskId, string mode, uint timeoutMs, string id)
    {
        Program.Assert(Regex.IsMatch(taskId, @"\Ash-[0-9]{8}t[0-9]{6}z-[a-f0-9]{6}\z") &&
            ValidId(id) && mode is "pass" or "fail" or "hold" && timeoutMs is >= 1000 and <= 60_000, "invalid fixture request");
        var root = new DirectoryInfo(Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..")));
        Program.Assert(root.Name.StartsWith("starhelm-test-", StringComparison.Ordinal) &&
            Directory.Exists(Path.Combine(root.FullName, "repo", ".git")), "expected an owned fixture layout");
        var worktree = new DirectoryInfo(Path.Combine(root.FullName, "instance", "worktrees", taskId));
        var bin = new DirectoryInfo(AppContext.BaseDirectory);
        var receipts = new DirectoryInfo(Path.Combine(root.FullName, "instance", "check-completions"));
        foreach (var directory in new[] { bin, worktree, receipts }) AssertPlainAncestors(directory);
        Program.Assert(File.Exists(Path.Combine(worktree.FullName, ".git")), "expected a linked fixture worktree");
        AssertPlainTree(worktree);
        AssertPlainTree(bin);
        // The helper may start, but does not grant access or launch the check until the host registers it.
        using Stream control = Console.OpenStandardInput();
        int start = control.ReadByte();
        // EOF before S proves the launcher did not create a Job or grant access.
        if (start is -1 or 'N')
        {
            Publish(receipts, id, taskId, new(WindowsIsolation.Disposition.Cancelled, null));
            return 0;
        }
        if (start != 'S') return 125;
        var owner = Task.Run(control.ReadByte);
        WindowsIsolation.CheckExit exit;
        using (var profile = new WindowsIsolation.Profile(id))
        {
            const InheritanceFlags inherited = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            Program.Grant(bin, profile.Sid, FileSystemRights.ReadAndExecute, inherited);
            try
            {
                Program.Grant(worktree, profile.Sid, FileSystemRights.ReadAndExecute, inherited);
                try { exit = WindowsIsolation.RunTaskFixture(profile.Sid, worktree.FullName, mode, timeoutMs, owner); }
                finally { Revoke(worktree, profile); }
            }
            finally { Revoke(bin, profile); }
        }
        Publish(receipts, id, taskId, exit);
        return 0;
    }

    private static void Publish(DirectoryInfo receipts, string id, string taskId, WindowsIsolation.CheckExit exit)
    {
        // The writer is the trusted launcher, outside the Job, after drain.
        // Publish only a flushed, complete record. A crash before the move leaves no proof.
        string complete = Path.Combine(receipts.FullName, id + ".json");
        string staging = complete + ".partial";
        using (var receipt = File.Open(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(receipt, new {
                version = 1, id, taskId, launcherPid = Environment.ProcessId,
                disposition = exit.Disposition.ToString(), exitCode = exit.ExitCode, activeProcesses = 0,
            });
            receipt.Flush(flushToDisk: true);
        }
        File.Move(staging, complete);
    }

    // Test-harness teardown only, after it has observed the injected launcher crash and descendant exit.
    // This does not publish completion or unblock an instance.
    internal static int CleanupProfile(string id)
    {
        Program.Assert(ValidId(id), "invalid fixture profile ID");
        WindowsIsolation.Profile.Delete("StarHelmProbe-" + id);
        return 0;
    }

    private static void AssertPlainAncestors(DirectoryInfo directory)
    {
        for (DirectoryInfo? dir = directory; dir is not null; dir = dir.Parent)
            Program.Assert((dir.Attributes & FileAttributes.ReparsePoint) == 0, $"fixture path contains a reparse point: {directory.FullName}");
    }

    private static void AssertPlainTree(DirectoryInfo directory)
    {
        // This fixture is tiny and owned by the test; no recursive traversal across a link.
        foreach (var item in directory.EnumerateFileSystemInfos())
        {
            Program.Assert((item.Attributes & FileAttributes.ReparsePoint) == 0, "fixture contains a reparse point");
            if (item is DirectoryInfo child) AssertPlainTree(child);
        }
    }

    private static void Revoke(DirectoryInfo directory, WindowsIsolation.Profile profile)
    {
        DirectorySecurity security = directory.GetAccessControl();
        security.PurgeAccessRules(profile.Sid);
        directory.SetAccessControl(security);
    }
}

using System.Security.AccessControl;
using System.Text.Json;
using System.Text.RegularExpressions;

// An integration-test transport, not a service and not an arbitrary command runner.
internal static class TaskCheckFixture
{
    internal static int Run(string taskId, string mode, uint timeoutMs)
    {
        Program.Assert(Regex.IsMatch(taskId, @"\Ash-[0-9]{8}t[0-9]{6}z-[a-f0-9]{6}\z") &&
            mode is "pass" or "fail" or "hold" && timeoutMs is >= 1000 and <= 60_000, "invalid fixture request");
        var root = new DirectoryInfo(Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..")));
        Program.Assert(root.Name.StartsWith("starhelm-test-", StringComparison.Ordinal) &&
            Directory.Exists(Path.Combine(root.FullName, "repo", ".git")), "expected an owned fixture layout");
        var worktree = new DirectoryInfo(Path.Combine(root.FullName, "instance", "worktrees", taskId));
        var bin = new DirectoryInfo(AppContext.BaseDirectory);
        for (DirectoryInfo? dir = bin; dir is not null; dir = dir.Parent)
            Program.Assert((dir.Attributes & FileAttributes.ReparsePoint) == 0, "fixture runtime path contains a reparse point");
        for (DirectoryInfo? dir = worktree; dir is not null; dir = dir.Parent)
            Program.Assert((dir.Attributes & FileAttributes.ReparsePoint) == 0, "fixture path contains a reparse point");
        Program.Assert(File.Exists(Path.Combine(worktree.FullName, ".git")), "expected a linked fixture worktree");
        AssertPlainTree(worktree);
        AssertPlainTree(bin);
        // The helper may start, but does not grant access or launch the check until the host registers it.
        using Stream control = Console.OpenStandardInput();
        if (control.ReadByte() != 'S') return 125;
        var owner = Task.Run(control.ReadByte);
        using var profile = new WindowsIsolation.Profile();
        const InheritanceFlags inherited = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        Program.Grant(bin, profile.Sid, FileSystemRights.ReadAndExecute, inherited);
        try
        {
            Program.Grant(worktree, profile.Sid, FileSystemRights.ReadAndExecute, inherited);
            WindowsIsolation.CheckExit exit;
            try { exit = WindowsIsolation.RunTaskFixture(profile.Sid, worktree.FullName, mode, timeoutMs, owner); }
            finally { Revoke(worktree, profile); }
            // The target can read this directory but cannot create a completion record there.
            using var receipt = File.Open(Path.Combine(bin.FullName, taskId + ".receipt.json"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
            JsonSerializer.Serialize(receipt, new {
                version = 1, disposition = exit.Disposition.ToString(), exitCode = exit.ExitCode, activeProcesses = 0,
            });
        }
        finally { Revoke(bin, profile); }
        return 0;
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

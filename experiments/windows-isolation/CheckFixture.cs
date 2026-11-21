using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;

// Fixed test only. Never point the runner at a user repository or run a repository-provided script.
internal static class CheckFixture
{
    internal static int Run(string node, string git)
    {
        RequireTool(node, "node.exe");
        RequireTool(git, "git.exe");
        using var profile = new WindowsIsolation.Profile();
        var root = Directory.CreateTempSubdirectory("StarHelmIsolation-");
        try
        {
            string launcher = Program.StageFixture(root, profile.Sid);
            File.Copy(node, Path.Combine(root.FullName, "bin", "node.exe"));
            var worktree = PrepareWorktree(root, git, profile.Sid);
            string head = Git(git, worktree.FullName, "rev-parse", "HEAD");
            Console.WriteLine($"Fixture: Windows {Environment.OSVersion.Version}; .NET {Environment.Version}; Git HEAD {head}");
            Exercise(root, worktree, launcher, profile.Sid, "pass", 0);
            Exercise(root, worktree, launcher, profile.Sid, "fail", 42);
            Exercise(root, worktree, launcher, profile.Sid, "timeout", WindowsIsolation.DeadlineExit);
            Exercise(root, worktree, launcher, profile.Sid, "cancel", null);
            Program.Assert(Git(git, worktree.FullName, "rev-parse", "HEAD") == head &&
                Git(git, worktree.FullName, "status", "--porcelain", "--untracked-files=all") == "",
                "check fixture altered the locked snapshot");
            Console.WriteLine("PASS worktree HEAD and tracked checkout unchanged");
        }
        finally
        {
            // Git creates loose objects with the read-only bit. Only touch files below the
            // private Git object store created by this harness; never follow reparse entries.
            var objects = new DirectoryInfo(Path.Combine(root.FullName, "origin", ".git", "objects"));
            if (objects.Exists)
            {
                var enumeration = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
                foreach (FileInfo file in objects.EnumerateFiles("*", enumeration)) file.IsReadOnly = false;
            }
            Program.RemoveFixture(root);
        }
        string profileFolder = profile.LocalFolder();
        profile.Dispose();
        Program.Assert(!Directory.Exists(profileFolder), "temporary AppContainer local folder still exists");
        return 0;
    }

    private static DirectoryInfo PrepareWorktree(DirectoryInfo root, string git, SecurityIdentifier sid)
    {
        var origin = root.CreateSubdirectory("origin");
        string host = origin.FullName;
        var worktree = new DirectoryInfo(Path.Combine(root.FullName, "check worktree"));
        Git(git, host, "init", "--template=");
        File.WriteAllText(Path.Combine(host, ".gitignore"), "/.probe-state/\n");
        File.WriteAllText(Path.Combine(host, "fixture.json"), "{\"answer\":42}");
        File.WriteAllText(Path.Combine(host, "check suite.cjs"), Script);
        Git(git, host, "add", "--", ".gitignore", "fixture.json", "check suite.cjs");
        Git(git, host, "-c", "user.name=StarHelm Fixture", "-c", "user.email=fixture@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "-m", "Fixed check fixture");
        Git(git, host, "worktree", "add", "--detach", worktree.FullName, "HEAD");
        worktree.CreateSubdirectory(".probe-state");
        Program.Grant(worktree, sid, FileSystemRights.ReadAndExecute, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        var scratch = new DirectoryInfo(Path.Combine(worktree.FullName, ".probe-state"));
        Program.Grant(scratch, sid, FileSystemRights.Modify, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        using var label = Program.Start(Path.Combine(Environment.SystemDirectory, "icacls.exe"), scratch.FullName, "/setintegritylevel", "(OI)(CI)L", "/Q");
        Program.Assert(Program.WaitExit(label, "label check scratch") == 0, "could not set low integrity on check scratch");
        return worktree;
    }

    private static void Exercise(DirectoryInfo root, DirectoryInfo worktree, string launcher, SecurityIdentifier sid, string mode, int? expectedExit)
    {
        var start = Program.NoWindow(launcher, "launch-check", sid.Value, mode);
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.Environment[Program.FixtureSecret] = "host-only-canary";
        string logs = root.CreateSubdirectory("host logs").FullName;
        string stdoutPath = Path.Combine(logs, mode + ".stdout");
        string stderrPath = Path.Combine(logs, mode + ".stderr");
        using var process = Process.Start(start) ?? throw new InvalidOperationException("launch-check did not start");
        Task stdout = Save(process.StandardOutput.BaseStream, stdoutPath);
        Task stderr = Save(process.StandardError.BaseStream, stderrPath);
        try
        {
            if (mode is "timeout" or "cancel")
            {
                using var parent = Program.WaitProcess(Path.Combine(worktree.FullName, ".probe-state", $"{mode}.root"), process);
                using var child = Program.WaitProcess(Path.Combine(worktree.FullName, ".probe-state", $"{mode}.child"), process);
                if (mode == "cancel") process.Kill(entireProcessTree: false);
                _ = Program.WaitExit(process, mode);
                Program.Assert(parent.WaitForExit(5000) && child.WaitForExit(5000), $"check process survived {mode}");
            }
            int code = Program.WaitExit(process, mode);
            Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
            string output = File.ReadAllText(stdoutPath), error = File.ReadAllText(stderrPath);
            Console.Write(output);
            Console.Error.Write(error);
            Program.Assert(expectedExit is null ? code != 0 : code == expectedExit,
                $"{mode} exit {code}; expected {(expectedExit is null ? "a nonzero cancellation exit" : expectedExit)}");
            Program.Assert(output.Contains($"fixture stdout {mode}", StringComparison.Ordinal) &&
                error.Contains($"fixture stderr {mode}", StringComparison.Ordinal), $"{mode}: missing redirected output");
            Program.Assert(error.Contains("check deadline reached", StringComparison.Ordinal) == (mode == "timeout"),
                $"{mode}: incorrect launcher deadline evidence");
            Console.WriteLine($"PASS {mode}: exit={code}; stdout sha256={Digest(stdoutPath)}; stderr sha256={Digest(stderrPath)}");
        }
        catch
        {
            if (process.HasExited)
            {
                Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
                Console.Write(File.ReadAllText(stdoutPath));
                Console.Error.Write(File.ReadAllText(stderrPath));
            }
            throw;
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: false);
                _ = process.WaitForExit(5000);
            }
            Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
        }
    }

    private static async Task Save(Stream source, string path)
    {
        using var output = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
        await source.CopyToAsync(output);
    }

    private static string Digest(string path)
    {
        using var data = File.OpenRead(path);
        return Convert.ToHexStringLower(SHA256.HashData(data));
    }

    private static string Git(string git, string cwd, params string[] args)
    {
        var start = Program.NoWindow(git, ["-c", "core.hooksPath=NUL", .. args]);
        start.WorkingDirectory = cwd;
        foreach (string key in start.Environment.Keys.Where(k => k.StartsWith("GIT_", StringComparison.OrdinalIgnoreCase)).ToArray())
            start.Environment.Remove(key);
        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
        start.Environment["GIT_CONFIG_GLOBAL"] = "NUL";
        start.RedirectStandardOutput = start.RedirectStandardError = true;
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Git fixture setup did not start");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        int code = Program.WaitExit(process, "Git fixture setup");
        Program.Assert(code == 0, $"Git fixture setup: {stderr.GetAwaiter().GetResult()}");
        return stdout.GetAwaiter().GetResult().Trim();
    }

    private static void RequireTool(string path, string fileName) => Program.Assert(
        Path.IsPathFullyQualified(path) && Path.GetFileName(path).Equals(fileName, StringComparison.OrdinalIgnoreCase) && File.Exists(path),
        $"Supply the absolute path to a trusted {fileName} installation");

    private const string Script = """
        'use strict';
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const { spawn } = require('node:child_process');
        const mode = process.argv[2];
        const state = path.join(process.cwd(), '.probe-state');
        if (mode === 'child') {
          fs.writeFileSync(path.join(state, process.argv[3] + '.child'), String(process.pid));
          setTimeout(() => { process.exitCode = 99; }, 60_000);
        } else {
          assert.equal(JSON.parse(fs.readFileSync('fixture.json')).answer, 42);
          assert.equal(process.env.STARHELM_PROBE_FIXTURE_SECRET, undefined);
          assert.equal(fs.readSync(0, Buffer.alloc(1)), 0, 'stdin should be closed');
          const denied = { code: /^(EPERM|EACCES)$/ };
          assert.throws(() => fs.writeFileSync('fixture.json', 'modified'), denied);
          const metadata = fs.readFileSync('.git', 'utf8').trim().slice('gitdir: '.length);
          assert.throws(() => fs.readFileSync(path.join(metadata, 'HEAD')), denied);
          process.stdout.write(`fixture stdout ${mode} (${process.version})\n`);
          process.stderr.write(`fixture stderr ${mode}\n`);
          if (mode === 'fail') process.exitCode = 42;
          if (mode === 'cancel' || mode === 'timeout') {
            fs.writeFileSync(path.join(state, mode + '.root'), String(process.pid));
            const child = spawn(process.execPath, ['--preserve-symlinks-main', __filename, 'child', mode], {
              stdio: 'inherit', windowsHide: true, shell: false,
            });
            child.on('error', error => { throw error; });
            setTimeout(() => { process.exit(99); }, 60_000);
          }
        }
        """;
}

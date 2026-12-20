using System.Security.Principal;
using System.Text.Json;

namespace StarHelm.Launcher;

internal static class Program
{
  private static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

  /// <summary>
  /// The host's stdio pipes die with the host. Writing to them must never take
  /// the launcher down before it can record a receipt, so every console write
  /// is best-effort.
  /// </summary>
  private static void TryWrite(string text, bool error)
  {
    try
    {
      if (error) Console.Error.WriteLine(text);
      else Console.WriteLine(text);
    }
    catch { /* a broken pipe must not stop receipt or audit bookkeeping */ }
  }

  private static int Main(string[] args)
  {
    // Stdio may already be broken if the host died while this process started;
    // encoding setup must not stop the receipt bookkeeping below.
    try { Console.OutputEncoding = System.Text.Encoding.UTF8; } catch { }
    try
    {
      if (args.Length == 0) throw new ArgumentException("Run StarHelmLauncher with verify or run.");
      return args[0] switch
      {
        "verify" => Verify(args),
        "run" => Run(args),
        _ => throw new ArgumentException($"Unknown launcher command: {args[0]}"),
      };
    }
    catch (Exception error)
    {
      TryWrite(JsonSerializer.Serialize(new { trusted = false, reasons = new[] { $"launcher-error: {error.Message}" } }, Json), error: true);
      return 125;
    }
  }

  private static int Verify(string[] args)
  {
    string configPath = Option(args, "--config");
    string launcherPath = Environment.ProcessPath ?? throw new InvalidOperationException("Missing launcher process path");
    var (config, reasons) = ConfigLoader.Load(configPath, launcherPath);
    if (config is null) return Refuse(reasons);
    var profile = ConfigLoader.Profile(config);
    reasons.AddRange(profile.Reasons);
    if (!profile.Ok) return Refuse(reasons);
    TryWrite($"profile lifecycle: {Describe(profile.Info)}", error: true);
    var result = new VerifyResult(1, true, config.Purpose, config.Mechanism,
      ConfigLoader.LauncherIdentity(launcherPath), profile.Sid, profile.Info, reasons);
    TryWrite(JsonSerializer.Serialize(result, Json), error: false);
    return 0;
  }

  private static int Run(string[] args)
  {
    string configPath = Option(args, "--config");
    string purpose = Option(args, "--purpose");
    string executable = Path.GetFullPath(Option(args, "--executable"));
    string cwd = Path.GetFullPath(Option(args, "--cwd"));
    string audit = Path.GetFullPath(Option(args, "--audit"));
    string launchId = OptionalOption(args, "--launch-id") ?? Guid.NewGuid().ToString("N");
    int hostPid = int.TryParse(OptionalOption(args, "--host-pid"), out int parsedHost) ? parsedHost : 0;
    // Holding the process object keeps the OS handle open, so HasExited stays
    // accurate even if the PID is reused while the launcher runs.
    System.Diagnostics.Process? hostProcess = null;
    bool hostMissing = false;
    if (hostPid > 0)
    {
      try { hostProcess = System.Diagnostics.Process.GetProcessById(hostPid); }
      catch { hostProcess = null; hostMissing = true; }
    }
    if (!uint.TryParse(Option(args, "--timeout-ms"), out uint timeoutMs) || timeoutMs == 0)
      return Refuse(["run:invalid-timeout"]);

    int separator = Array.IndexOf(args, "--");
    if (separator < 0) return Refuse(["run:missing-argument-separator"]);
    var payloadArgs = args.Skip(separator + 1).ToArray();
    string launcherPath = Environment.ProcessPath ?? throw new InvalidOperationException("Missing launcher process path");

    var (config, reasons) = ConfigLoader.Load(configPath, launcherPath);
    if (config is null) return Refuse(reasons);
    if (!string.Equals(config.Purpose, purpose, StringComparison.Ordinal)) reasons.Add("purpose:mismatch");
    if (!config.Executables.Any(item => Path.GetFullPath(item.Path).Equals(executable, StringComparison.OrdinalIgnoreCase)))
      reasons.Add("executable:not-allowlisted");
    else
    {
      var rule = config.Executables.First(item => Path.GetFullPath(item.Path).Equals(executable, StringComparison.OrdinalIgnoreCase));
      if (ConfigLoader.Sha256(executable) != rule.Sha256.ToLowerInvariant()) reasons.Add("executable:hash-mismatch");
    }
    if (!Directory.Exists(cwd)) reasons.Add("cwd:missing");
    else if (!config.AllowedRoots.Any(root => IsInside(root, cwd))) reasons.Add("cwd:outside-allowed-roots");
    if (!Path.GetFullPath(audit).Equals(Path.GetFullPath(Path.Combine(config.AuditDir, Path.GetFileName(audit))), StringComparison.OrdinalIgnoreCase))
      reasons.Add("audit:outside-audit-dir");
    if (File.Exists(audit)) reasons.Add("audit:already-exists");
    if (reasons.Count > 0) return Refuse(reasons);

    var profile = ConfigLoader.Profile(config);
    reasons.AddRange(profile.Reasons);
    if (!profile.Ok) return Refuse(reasons);
    TryWrite($"profile lifecycle: {Describe(profile.Info)}", error: true);
    var request = new RunRequest(config, launcherPath, configPath, launchId, purpose, executable, payloadArgs, cwd,
      audit, timeoutMs, new SecurityIdentifier(profile.Sid), hostProcess);

    // If the host that asked for this launch is already gone, do not create a
    // payload: record a closed receipt instead so a later recovery can prove
    // that nothing ran. IsolationEngine re-checks right before the claim too.
    // The payload owns stdout: callers such as Claude Code --output-format json
    // write their machine-readable answer there. The launcher's own run summary
    // goes to stderr (next to the profile lifecycle line) so it can never
    // corrupt or be mistaken for payload output. verify keeps stdout for host
    // verification to parse.
    if (hostMissing || hostProcess is { HasExited: true })
    {
      IsolationEngine.WriteHostGoneReceipt(request);
      TryWrite(JsonSerializer.Serialize(new
      {
        trusted = true,
        purpose,
        exitCode = 0,
        timedOut = false,
        activeProcesses = 0,
        disposition = "host-gone",
        audit,
      }, Json), error: true);
      return 0;
    }

    var result = IsolationEngine.Run(request);
    TryWrite(JsonSerializer.Serialize(new
    {
      trusted = true,
      purpose,
      exitCode = result.ExitCode,
      timedOut = result.TimedOut,
      activeProcesses = result.ActiveProcesses,
      audit,
    }, Json), error: true);
    return result.ExitCode;
  }

  private static int Refuse(IEnumerable<string> reasons)
  {
    var list = reasons.Distinct().ToList();
    TryWrite(JsonSerializer.Serialize(new { trusted = false, reasons = list }, Json), error: true);
    return 2;
  }

  private static string Describe(ProfileInfo? info) => info is null
    ? "unavailable"
    : $"created={info.Created}; reused={info.Reused}; createHResult={info.CreateHResult}; deriveHResult={info.DeriveHResult}; folderResolved={info.FolderResolved}; folder={info.FolderPath}";

  private static string? OptionalOption(string[] args, string name)
  {
    int index = Array.IndexOf(args, name);
    return index >= 0 && index + 1 < args.Length && !args[index + 1].StartsWith("--", StringComparison.Ordinal)
      ? args[index + 1]
      : null;
  }

  private static string Option(string[] args, string name)
  {
    int index = Array.IndexOf(args, name);
    if (index < 0 || index + 1 >= args.Length || args[index + 1].StartsWith("--", StringComparison.Ordinal))
      throw new ArgumentException($"Missing value for {name}");
    return args[index + 1];
  }

  private static bool IsInside(string root, string candidate)
  {
    string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
    string fullCandidate = Path.GetFullPath(candidate) + Path.DirectorySeparatorChar;
    return fullCandidate.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase);
  }
}

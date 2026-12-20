using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace StarHelm.Launcher;

internal sealed record ExecutableRule(
  [property: JsonPropertyName("path")] string Path,
  [property: JsonPropertyName("sha256")] string Sha256);

internal sealed record LauncherConfig(
  [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
  [property: JsonPropertyName("purpose")] string Purpose,
  [property: JsonPropertyName("mechanism")] string Mechanism,
  [property: JsonPropertyName("launcherSha256")] string LauncherSha256,
  [property: JsonPropertyName("profileName")] string ProfileName,
  [property: JsonPropertyName("executables")] List<ExecutableRule> Executables,
  [property: JsonPropertyName("allowedRoots")] List<string> AllowedRoots,
  [property: JsonPropertyName("auditDir")] string AuditDir,
  [property: JsonPropertyName("evidencePath")] string EvidencePath,
  [property: JsonPropertyName("measuredAt")] string MeasuredAt,
  /// <summary>
  /// Extra environment variable names passed to the payload. The launcher only
  /// ever hands over the names listed here; every other host variable stays
  /// out of the AppContainer.
  /// </summary>
  [property: JsonPropertyName("envAllowlist")] List<string>? EnvAllowlist,
  /// <summary>
  /// AppContainer capabilities requested for this purpose. Only the Codex
  /// purposes may ask for a capability, and only "internetClient" exists: the
  /// model client must reach the model service, while the commands it starts
  /// stay inside the agent's own sandbox.
  /// </summary>
  [property: JsonPropertyName("capabilities")] List<string>? Capabilities,
  /// <summary>
  /// How the payload token is shaped.
  /// "appcontainer" (default) confines the payload in an AppContainer;
  /// "job-only" runs the payload with the caller's own token and confines only
  /// the process tree in the Job. In "job-only" mode StarHelm imposes no
  /// filesystem restriction on the payload — the payload must carry its own
  /// sandbox, and the mechanism name says so.
  /// </summary>
  [property: JsonPropertyName("tokenMode")] string? TokenMode);

internal sealed record VerifyResult(
  [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
  [property: JsonPropertyName("trusted")] bool Trusted,
  [property: JsonPropertyName("purpose")] string Purpose,
  [property: JsonPropertyName("mechanism")] string Mechanism,
  [property: JsonPropertyName("launcherSha256")] string LauncherSha256,
  [property: JsonPropertyName("profileSid")] string ProfileSid,
  [property: JsonPropertyName("profile")] ProfileInfo? Profile,
  [property: JsonPropertyName("reasons")] List<string> Reasons);

internal static class ConfigLoader
{
  private static readonly string[] Purposes = ["checks", "codex-readonly", "codex-write", "claude-code-readonly", "claude-code-write"];
  private const string Mechanism = "windows-appcontainer-token";
  /// <summary>Job-only mode: process containment, sandbox delegated to the payload.</summary>
  internal const string DelegatedMechanism = "windows-job-object-delegated-sandbox";

  internal static (LauncherConfig? Config, List<string> Reasons) Load(string configPath, string launcherPath)
  {
    var reasons = new List<string>();
    string fullConfig = Path.GetFullPath(configPath);
    string fullLauncher = Path.GetFullPath(launcherPath);
    if (!File.Exists(fullConfig)) return (null, ["config:missing"]);
    if (!File.Exists(fullLauncher)) return (null, ["launcher:missing"]);
    if (IsReparse(fullConfig)) return (null, ["config:reparse-point"]);
    if (IsReparse(fullLauncher)) return (null, ["launcher:reparse-point"]);

    LauncherConfig config;
    try
    {
      var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = false };
      config = JsonSerializer.Deserialize<LauncherConfig>(File.ReadAllText(fullConfig), options)
        ?? throw new JsonException("empty config");
    }
    catch (Exception error)
    {
      return (null, [$"config:invalid-json: {error.Message}"]);
    }

    if (config.SchemaVersion != 1) reasons.Add("config:schemaVersion");
    if (!Purposes.Contains(config.Purpose)) reasons.Add("config:purpose");
    if (!IsSha256(config.LauncherSha256)) reasons.Add("config:launcherSha256");
    if (string.IsNullOrWhiteSpace(config.ProfileName) || config.ProfileName.IndexOfAny([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar]) >= 0)
      reasons.Add("config:profileName");
    if (config.Executables is null || config.Executables.Count == 0) reasons.Add("config:executables");
    else foreach (var item in config.Executables)
      if (item is null || !IsAbsolute(item.Path) || !IsSha256(item.Sha256)) reasons.Add("config:executable-entry");
    if (config.AllowedRoots is null || config.AllowedRoots.Count == 0) reasons.Add("config:allowedRoots");
    else foreach (var root in config.AllowedRoots)
      if (!IsAbsolute(root)) reasons.Add("config:allowed-root-not-absolute");
    if (!IsAbsolute(config.AuditDir)) reasons.Add("config:auditDir-not-absolute");
    if (!IsAbsolute(config.EvidencePath)) reasons.Add("config:evidencePath-not-absolute");
    if (!DateTimeOffset.TryParse(config.MeasuredAt, out _)) reasons.Add("config:measuredAt");
    if (config.EnvAllowlist is not null)
      foreach (var name in config.EnvAllowlist)
        if (!IsAllowedEnvName(name)) reasons.Add($"config:env-allowlist-entry:{name}");
    string tokenMode = config.TokenMode ?? "appcontainer";
    if (tokenMode != "appcontainer" && tokenMode != "job-only") reasons.Add("config:tokenMode");
    if (tokenMode == "job-only")
    {
      // A formal check must be confined by StarHelm itself. Job-only confines
      // the process tree but delegates the write boundary to the payload, so it
      // can never stand in for the check sandbox.
      if (config.Purpose == "checks") reasons.Add("config:token-mode-for-checks-purpose");
      if (config.Capabilities is { Count: > 0 }) reasons.Add("config:capabilities-for-job-only");
      if (config.Mechanism != DelegatedMechanism) reasons.Add("config:mechanism-for-token-mode");
    }
    else if (config.Mechanism != Mechanism) reasons.Add("config:mechanism");
    if (config.Capabilities is not null)
    {
      foreach (var name in config.Capabilities)
        if (!AllowedCapabilities.Contains(name)) reasons.Add($"config:capability:{name}");
      if (config.Capabilities.Count > 1) reasons.Add("config:capability-count");
      // The checks purpose stays capability-free: a check command must never
      // reach the network.
      if (config.Capabilities.Count > 0 && config.Purpose == "checks")
        reasons.Add("config:capabilities-for-checks-purpose");
    }

    if (IsSha256(config.LauncherSha256) && LauncherIdentity(fullLauncher) != config.LauncherSha256.ToLowerInvariant())
      reasons.Add("launcher:hash-mismatch");

    if (config.Executables is not null)
      foreach (var item in config.Executables)
        if (IsAbsolute(item.Path) && IsSha256(item.Sha256) && File.Exists(item.Path) && Sha256(item.Path) != item.Sha256.ToLowerInvariant())
          reasons.Add($"executable:hash-mismatch:{Path.GetFileName(item.Path)}");

    if (!TrustedDirectory(Path.GetDirectoryName(fullConfig)!)) reasons.Add("config-dir:untrusted-write-acl");
    if (!TrustedFile(fullConfig)) reasons.Add("config-file:untrusted-write-acl");
    if (IsAbsolute(config.AuditDir))
    {
      if (!Directory.Exists(config.AuditDir)) reasons.Add("audit-dir:missing");
      else if (!TrustedDirectory(config.AuditDir)) reasons.Add("audit-dir:untrusted-write-acl");
    }
    if (IsAbsolute(config.EvidencePath))
    {
      if (!File.Exists(config.EvidencePath)) reasons.Add("evidence:missing");
      else
      {
        string text = File.ReadAllText(config.EvidencePath);
        if (text.Trim().Length < 50 || !text.Contains(config.Mechanism, StringComparison.Ordinal)) reasons.Add("evidence:substantive");
      }
    }
    if (config.AllowedRoots is not null)
      foreach (var root in config.AllowedRoots)
      {
        if (!Directory.Exists(root)) reasons.Add($"allowed-root:missing:{root}");
        else if (!TrustedDirectory(root)) reasons.Add($"allowed-root:untrusted-write-acl:{root}");
        else if (IsReparse(root)) reasons.Add($"allowed-root:reparse-point:{root}");
      }
    return (reasons.Count == 0 ? config : null, reasons);
  }

  internal static (bool Ok, string Sid, ProfileInfo? Info, List<string> Reasons) Profile(LauncherConfig config)
  {
    var reasons = new List<string>();
    try
    {
      using var profile = new AppContainer(config.ProfileName);
      if (profile.Info is { Created: true })
      {
        // This build created the profile, so nothing else can have granted it.
        GrantLedger.Register(profile.Sid, "profile-created");
        return (true, profile.Sid.Value, profile.Info, reasons);
      }
      if (!GrantLedger.IsRegistered(profile.Sid))
      {
        reasons.Add("profile:provenance-unconfirmed: this profile predates the current launcher build; " +
          "its earlier grants cannot be enumerated. Install a new -Version (which uses a new profile) " +
          "or clean up the old grants manually.");
        return (false, profile.Sid.Value, profile.Info, reasons);
      }
      return (true, profile.Sid.Value, profile.Info, reasons);
    }
    catch (Exception error)
    {
      reasons.Add($"profile:unavailable: {error.Message}");
      return (false, string.Empty, null, reasons);
    }
  }

  internal static string Sha256(string path)
  {
    using var stream = File.OpenRead(path);
    return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(stream)).ToLowerInvariant();
  }

  internal static string Sha256Text(string value)
  {
    return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
      System.Text.Encoding.UTF8.GetBytes(value.ToUpperInvariant()))).ToLowerInvariant();
  }

  // The .exe apphost is unchanged across code edits; bind the managed payload too.
  internal static string LauncherIdentity(string launcherPath)
  {
    string dll = Path.ChangeExtension(launcherPath, ".dll");
    if (!File.Exists(dll)) throw new FileNotFoundException("Launcher payload is missing", dll);
    byte[] bytes = [.. File.ReadAllBytes(launcherPath), .. File.ReadAllBytes(dll)];
    return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();
  }

  private static readonly string[] AllowedCapabilities = ["internetClient"];

  /// <summary>Environment names the launcher may hand to a payload.</summary>
  internal static bool IsAllowedEnvName(string? name)
  {
    if (string.IsNullOrEmpty(name)) return false;
    if (name.Length > 64) return false;
    if (!char.IsLetter(name[0]) && name[0] != '_') return false;
    foreach (char c in name)
      if (!char.IsLetterOrDigit(c) && c != '_') return false;
    // The launcher always sets these itself; an allowlist entry would only
    // shadow the controlled value.
    return name is not ("PATH" or "SystemRoot" or "LOCALAPPDATA" or "DOTNET_EnableDiagnostics");
  }

  private static bool IsSha256(string? value) => value is { Length: 64 } && value.All(Uri.IsHexDigit);
  private static bool IsAbsolute(string? value) => !string.IsNullOrWhiteSpace(value) && Path.IsPathFullyQualified(value) && !IsReparse(value);
  private static bool IsReparse(string path)
  {
    FileSystemInfo? info = File.Exists(path) ? new FileInfo(path) : Directory.Exists(path) ? new DirectoryInfo(path) : null;
    return info is not null && (info.Attributes & FileAttributes.ReparsePoint) != 0;
  }

  private static bool TrustedFile(string path) => Trusted(path, file: true);
  private static bool TrustedDirectory(string path) => Trusted(path, file: false);

  private static bool Trusted(string path, bool file)
  {
    try
    {
      FileSystemSecurity acl = file ? new FileInfo(path).GetAccessControl() : new DirectoryInfo(path).GetAccessControl();
      var current = WindowsIdentity.GetCurrent().User!;
      var system = new SecurityIdentifier("S-1-5-18");
      var admins = new SecurityIdentifier("S-1-5-32-544");
      foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
      {
        if (rule.AccessControlType != AccessControlType.Allow || (rule.FileSystemRights & AclPolicy.WriteBits) == 0) continue;
        var sid = (SecurityIdentifier)rule.IdentityReference;
        if (sid.Equals(current) || sid.Equals(system) || sid.Equals(admins)) continue;
        // AppContainer SIDs are the intended least-privilege writers inside the
        // approved workspace; they are derived from this launcher's profile name.
        if (sid.Value.StartsWith("S-1-15-2-", StringComparison.Ordinal)) continue;
        return false;
      }
      return true;
    }
    catch
    {
      return false;
    }
  }
}

/// <summary>
/// One definition of "can write" for both the launcher's trust checks and the
/// work-directory grant. Only atomic write bits are consulted: combined values
/// such as Modify and FullControl also contain read bits, so intersecting them
/// would report a read-only ACE as a write grant.
/// </summary>
internal static class AclPolicy
{
  internal static readonly FileSystemRights WriteBits =
    FileSystemRights.WriteData | FileSystemRights.AppendData |
    FileSystemRights.WriteExtendedAttributes | FileSystemRights.WriteAttributes |
    FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles |
    FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;

  internal static bool HasWrite(FileSystemSecurity acl, SecurityIdentifier sid)
  {
    foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
    {
      if (rule.AccessControlType != AccessControlType.Allow) continue;
      if (!rule.IdentityReference.Equals(sid)) continue;
      if ((rule.FileSystemRights & WriteBits) != 0) return true;
    }
    return false;
  }
}

/// <summary>
/// Per-profile bookkeeping. The directory is keyed on the SID so it cannot be
/// redirected by changing the config or the audit directory. The marker
/// records that this build created the profile: a profile without it may have
/// been created by an earlier build, whose grants cannot be enumerated.
/// </summary>
internal static class GrantLedger
{
  internal static string Root => Path.Combine(
    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StarHelm", "grants");

  internal static string Directory(SecurityIdentifier sid) => Path.Combine(Root, sid.Value.ToLowerInvariant());

  private static string MarkerPath(SecurityIdentifier sid) => Path.Combine(Directory(sid), "profile.marker");

  internal static bool IsRegistered(SecurityIdentifier sid) => File.Exists(MarkerPath(sid));

  internal static void Register(SecurityIdentifier sid, string origin)
  {
    string directory = Directory(sid);
    System.IO.Directory.CreateDirectory(directory);
    File.WriteAllText(MarkerPath(sid), JsonSerializer.Serialize(new
    {
      schemaVersion = 1,
      profileSid = sid.Value,
      registeredAt = DateTimeOffset.UtcNow,
      origin,
    }, new JsonSerializerOptions { WriteIndented = true }));
  }
}

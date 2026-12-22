using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Windows;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private sealed record LibraryEntry(string Path, JsonObject Data, string Label);
    private static readonly HttpClient Notifications = new(new HttpClientHandler { AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(5) };
    private readonly Dictionary<string, string> previewedRevisions = [];

    private string LibraryDirectory(string group) => Path.Combine(home, "library", group);

    private string[] AllowedLibraryDirectories() =>
    [
        LibraryDirectory("scripts"),
        LibraryDirectory("watches"),
        LibraryDirectory("desktop-routines"),
        LibraryDirectory("change-requests"),
        ..FlowDirectories()
    ];

    internal static bool IsPathInsideDirectory(string baseDir, string candidatePath)
    {
        if (string.IsNullOrWhiteSpace(baseDir) || string.IsNullOrWhiteSpace(candidatePath)) return false;
        var fullBase = Path.GetFullPath(baseDir)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var fullCandidate = Path.GetFullPath(candidatePath);
        return fullCandidate.StartsWith(fullBase, StringComparison.OrdinalIgnoreCase);
    }

    internal static string ComputeRevision(string content)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(content));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private void LibraryGroupChanged(object sender, RoutedEventArgs e)
    {
        if (LibraryItems != null) RefreshLibrary();
    }

    private void RefreshLibrary()
    {
        var entries = new List<LibraryEntry>();
        var directories = LibraryGroup.SelectedIndex switch
        {
            1 => new[] { LibraryDirectory("watches") },
            2 => FlowDirectories(),
            3 => new[] { LibraryDirectory("change-requests") },
            _ => new[] { LibraryDirectory("scripts") }
        };
        foreach (var directory in directories.Where(Directory.Exists))
        {
            foreach (var file in Directory.EnumerateFiles(directory, "*.json"))
            {
                try
                {
                    var data = JsonNode.Parse(File.ReadAllText(file))?.AsObject();
                    if (data?["name"]?.ToString() is not { } name) continue;
                    var context = data["origin"]?.ToString() ?? data["site"]?.ToString();
                    var disabled = data["enabled"]?.GetValue<bool>() == false ? " · Off" : "";
                    entries.Add(new(file, data, context == null ? name + disabled : $"{name} · {context}{disabled}"));
                }
                catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidOperationException) { }
            }
        }
        LibraryItems.DisplayMemberPath = "Label";
        LibraryItems.ItemsSource = entries.OrderBy(entry => entry.Label).ToArray();
        ImportOrigin.Visibility = LibraryGroup.SelectedIndex == 0 ? Visibility.Visible : Visibility.Collapsed;
        CheckWatch.Visibility = LibraryGroup.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        EditFlow.Visibility = LibraryGroup.SelectedIndex == 2 ? Visibility.Visible : Visibility.Collapsed;
        LibraryActions.Visibility = LibraryGroup.SelectedIndex == 3 ? Visibility.Collapsed : Visibility.Visible;
        RequestActions.Visibility = LibraryGroup.SelectedIndex == 3 ? Visibility.Visible : Visibility.Collapsed;
        if (LibraryGroup.SelectedIndex != 3) CloseChangeRequest();
        if (LibraryGroup.SelectedIndex != 2) CloseWorkflowEditor();
    }

    private string[] FlowDirectories()
    {
        var path = Path.Combine(home, "sites");
        var folders = Directory.Exists(path) ? Directory.GetDirectories(path).Select(site => Path.Combine(site, "flows")) : [];
        return folders.Append(LibraryDirectory("desktop-routines")).ToArray();
    }

    private static string Extension(LibraryEntry entry) => entry.Data["kind"]?.ToString() switch
        { "css" => ".user.css", "javascript" => ".user.js", _ => ".json" };

    private static string ExportName(LibraryEntry entry)
    {
        var name = Regex.Replace(entry.Data["name"]!.ToString(), "[^a-zA-Z0-9_-]", "-").Trim('-');
        return (name.Length == 0 ? "wintether-item" : name[..Math.Min(60, name.Length)]) + Extension(entry);
    }

    private static string ExportContent(LibraryEntry entry) => entry.Data["code"]?.ToString() ?? entry.Data.ToJsonString();

    private async void CheckWatchNow(object sender, RoutedEventArgs e)
    {
        if (LibraryGroup.SelectedIndex != 1 || LibraryItems.SelectedItem is not LibraryEntry entry ||
            !Guid.TryParse(entry.Data["id"]?.ToString(), out var id)) return;
        var basePath = AppContext.BaseDirectory;
        var start = new ProcessStartInfo(Path.Combine(basePath, "node.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.ArgumentList.Add(Path.GetFullPath(Path.Combine(basePath, "..", "host", "wintether.js")));
        start.ArgumentList.Add("watches");
        start.ArgumentList.Add(id.ToString());
        start.Environment["WINTETHER_HOME"] = home;
        CheckWatch.IsEnabled = false;
        LibraryStatus.Text = "Checking watcher…";
        try
        {
            using var child = Process.Start(start) ?? throw new InvalidOperationException();
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            await child.WaitForExitAsync();
            await errors;
            var result = JsonNode.Parse(await output) as JsonArray;
            LibraryStatus.Text = child.ExitCode != 0 ? "The watcher could not run." :
                result?.Count > 0 ? "Watcher condition matched." : "No new watcher alert.";
            if (result?.Count > 0) Play("perk");
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or System.ComponentModel.Win32Exception or System.Text.Json.JsonException)
        { LibraryStatus.Text = "The watcher could not run."; }
        finally { CheckWatch.IsEnabled = true; }
    }

    private async void Import(object sender, RoutedEventArgs e)
    {
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Filter = "Library bundles and scripts|*.json;*.user.js;*.user.css|Userscripts and styles|*.user.js;*.user.css|Library bundles (*.json)|*.json"
        };
        if (dialog.ShowDialog(this) != true) return;
        var file = new FileInfo(dialog.FileName);
        if (file.Name.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
        {
            if (file.Length is < 1 or > 2_000_000)
            {
                LibraryStatus.Text = "Choose a .json library bundle up to 2 MB.";
                return;
            }
            string bundleJson;
            try { bundleJson = File.ReadAllText(file.FullName); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                LibraryStatus.Text = "Could not read the selected bundle.";
                return;
            }
            var preview = await PreviewBundleCore(bundleJson, home);
            if (!preview.Ok || preview.PreviewText is null || preview.PreviewHash is null)
            {
                LibraryStatus.Text = preview.Status;
                return;
            }
            PreviewText.Text = preview.PreviewText;
            PreviewPanel.Visibility = Visibility.Visible;
            LibraryStatus.Text = preview.Status;
            var expectedHash = preview.PreviewHash;
            RequestConfirm("Import this library bundle? Scripts and watchers will land disabled.", async () =>
            {
                var result = await ImportBundleCore(bundleJson, expectedHash, home);
                LibraryStatus.Text = result.Status;
                if (result.Ok) RefreshLibrary();
            });
            return;
        }
        if (LibraryGroup.SelectedIndex != 0 || !Uri.TryCreate(ImportOrigin.Text, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || uri.UserInfo.Length > 0)
        {
            LibraryStatus.Text = "Choose Scripts and styles and enter the site origin first.";
            return;
        }
        if (file.Length is < 1 or > 32768 ||
            !(file.Name.EndsWith(".user.js", StringComparison.OrdinalIgnoreCase) ||
              file.Name.EndsWith(".user.css", StringComparison.OrdinalIgnoreCase)))
        {
            LibraryStatus.Text = "Choose a .user.js or .user.css file up to 32 KB.";
            return;
        }
        WithLibraryError(() =>
        {
            var dir = LibraryDirectory("scripts");
            Directory.CreateDirectory(dir);
            var id = Guid.NewGuid().ToString();
            var targetPath = Path.Combine(dir, id + ".json");
            if (!IsPathInsideDirectory(dir, targetPath)) throw new InvalidOperationException("Invalid script path.");
            var record = new JsonObject
            {
                ["id"] = id, ["origin"] = uri.GetLeftPart(UriPartial.Authority),
                ["kind"] = file.Extension.Equals(".css", StringComparison.OrdinalIgnoreCase) ? "css" : "javascript",
                ["name"] = file.Name[..Math.Min(80, file.Name.Length)], ["code"] = File.ReadAllText(file.FullName),
                ["enabled"] = false
            };
            WriteEntry(targetPath, record, replace: false);
            LibraryStatus.Text = "Imported. Review the code before enabling it.";
            RefreshLibrary();
        });
    }

    private void PreviewItem(object sender, RoutedEventArgs e)
    {
        if (LibraryItems.SelectedItem is not LibraryEntry entry) return;
        if (!AllowedLibraryDirectories().Any(dir => IsPathInsideDirectory(dir, entry.Path)))
        {
            LibraryStatus.Text = "Refusing to read an item outside the library directory.";
            return;
        }
        WithLibraryError(() =>
        {
            var raw = File.ReadAllText(entry.Path);
            previewedRevisions[entry.Path] = ComputeRevision(raw);
            PreviewText.Text = BuildPreviewTextCore(entry.Data, raw);
            PreviewPanel.Visibility = Visibility.Visible;
        });
    }

    internal static string BuildPreviewTextCore(JsonObject data, string? rawContent = null)
    {
        var content = rawContent ?? data.ToJsonString();
        var revision = ComputeRevision(content);
        var name = data["name"]?.ToString() ?? "?";
        var origin = data["origin"]?.ToString() ?? data["site"]?.ToString();
        if (string.IsNullOrWhiteSpace(origin) && data["url"]?.ToString() is { } watchUrl &&
            Uri.TryCreate(watchUrl, UriKind.Absolute, out var parsedWatch))
        {
            origin = parsedWatch.GetLeftPart(UriPartial.Authority);
        }
        var actions = new List<string>();
        if (data["kind"]?.ToString() is { Length: > 0 } kind) actions.Add(kind);
        else if (data["url"] != null && data["interval_minutes"] != null) actions.Add("poll");
        else if (data["steps"] is JsonArray steps)
        {
            foreach (var step in steps.OfType<JsonObject>())
            {
                var action = step["do"]?.ToString() ?? step["action"]?.ToString();
                if (!string.IsNullOrWhiteSpace(action)) actions.Add(action);
            }
        }
        else if (data["message"] != null) actions.Add("change-request");

        var inputs = new List<string>();
        if (data["inputs"] is JsonArray inputArray)
        {
            foreach (var item in inputArray.OfType<JsonObject>())
            {
                var inputName = item["name"]?.ToString();
                if (!string.IsNullOrWhiteSpace(inputName)) inputs.Add(inputName);
            }
        }
        if (data["steps"] is JsonArray stepArray)
        {
            foreach (var step in stepArray.OfType<JsonObject>())
            {
                var stepInput = step["input"]?.ToString();
                if (!string.IsNullOrWhiteSpace(stepInput) && !inputs.Contains(stepInput)) inputs.Add(stepInput);
            }
        }

        var body = data["code"]?.ToString() ?? data.ToJsonString();
        var sizeBytes = Encoding.UTF8.GetByteCount(data["code"]?.ToString() ?? content);
        var enabledText = data["enabled"] is JsonValue ev && ev.TryGetValue<bool>(out var enabled)
            ? (enabled ? "true" : "false")
            : "N/A";
        var header = new[]
        {
            $"Name: {name}",
            $"Origin / Site: {origin ?? "N/A"}",
            $"Actions / Kind: {(actions.Count > 0 ? string.Join(", ", actions) : "unknown")}",
            $"Inputs: {(inputs.Count > 0 ? string.Join(", ", inputs) : "none")}",
            $"Size: {sizeBytes} bytes",
            $"Enabled: {enabledText}",
            $"Revision: {revision}",
            "---",
            body
        };
        return string.Join(Environment.NewLine, header);
    }

    private void ClosePreview(object sender, RoutedEventArgs e)
    {
        PreviewPanel.Visibility = Visibility.Collapsed;
        LibraryItems.Focus();
    }

    private Func<Task>? confirmAction;

    private void RequestConfirm(string text, Func<Task> action)
    {
        ConfirmText.Text = text;
        confirmAction = action;
        ConfirmPanel.Visibility = Visibility.Visible;
        Dispatcher.BeginInvoke((Action)(() => ConfirmYes.Focus()));
    }

    private async void ConfirmAction(object sender, RoutedEventArgs e)
    {
        var action = confirmAction;
        confirmAction = null;
        ConfirmPanel.Visibility = Visibility.Collapsed;
        LibraryItems.Focus();
        if (action != null) await action();
    }

    private void CancelConfirm(object sender, RoutedEventArgs e)
    {
        confirmAction = null;
        ConfirmPanel.Visibility = Visibility.Collapsed;
        LibraryItems.Focus();
    }

    private void ExportItem(object sender, RoutedEventArgs e)
    {
        if (LibraryItems.SelectedItem is not LibraryEntry entry) return;
        if (!AllowedLibraryDirectories().Any(dir => IsPathInsideDirectory(dir, entry.Path)))
        {
            LibraryStatus.Text = "Refusing to export an item outside the library directory.";
            return;
        }
        var dialog = new Microsoft.Win32.SaveFileDialog { FileName = ExportName(entry) };
        if (dialog.ShowDialog(this) == true) WithLibraryError(() => File.WriteAllText(dialog.FileName, ExportContent(entry)));
    }

    private void ToggleItem(object sender, RoutedEventArgs e)
    {
        if (LibraryGroup.SelectedIndex is 2 or 3 || LibraryItems.SelectedItem is not LibraryEntry entry) return;
        if (LibraryGroup.SelectedIndex == 0)
        {
            WithLibraryError(() =>
            {
                previewedRevisions.TryGetValue(entry.Path, out var previewed);
                var result = ToggleScriptCore(entry.Path, LibraryDirectory("scripts"), previewed);
                LibraryStatus.Text = result.Status;
                if (!result.Ok) return;
                if (result.NewRevision != null) previewedRevisions[entry.Path] = result.NewRevision;
                RefreshLibrary();
                Play("latch");
            });
            return;
        }
        if (!IsPathInsideDirectory(LibraryDirectory("watches"), entry.Path))
        {
            LibraryStatus.Text = "Invalid watcher path.";
            return;
        }
        WithLibraryError(() =>
        {
            var record = JsonNode.Parse(File.ReadAllText(entry.Path))!.AsObject();
            record["enabled"] = record["enabled"]?.GetValue<bool>() == false;
            WriteEntry(entry.Path, record, replace: true);
            RefreshLibrary();
            Play("latch");
        });
    }

    internal static (bool Ok, string Status, JsonObject? Updated, string? NewRevision) ToggleScriptCore(
        string path, string scriptsDir, string? previewedRevision)
    {
        if (!IsPathInsideDirectory(scriptsDir, path) || !File.Exists(path))
            return (false, "Invalid script path.", null, null);
        var raw = File.ReadAllText(path);
        var currentRevision = ComputeRevision(raw);
        if (string.IsNullOrEmpty(previewedRevision))
            return (false, "Preview this script before enabling or disabling it.", null, null);
        if (!string.Equals(previewedRevision, currentRevision, StringComparison.OrdinalIgnoreCase))
            return (false, "This script changed since it was previewed. Preview it again before changing it.", null, null);
        var record = JsonNode.Parse(raw)?.AsObject();
        if (record is null)
            return (false, "Invalid script record.", null, null);
        var originText = record["origin"]?.ToString() ?? "";
        if (!Uri.TryCreate(originText, UriKind.Absolute, out var originUri) ||
            originUri.Scheme is not ("http" or "https") || originUri.UserInfo.Length > 0)
        {
            return (false, "Script origin must be a valid http(s) URL without userinfo.", null, null);
        }
        record["origin"] = originUri.GetLeftPart(UriPartial.Authority);
        var nextEnabled = record["enabled"]?.GetValue<bool>() == false;
        record["enabled"] = nextEnabled;
        WriteEntry(path, record, replace: true);
        var newRevision = ComputeRevision(File.ReadAllText(path));
        return (true, nextEnabled ? "Script enabled." : "Script disabled.", record, newRevision);
    }

    private void DuplicateItem(object sender, RoutedEventArgs e)
    {
        if (LibraryGroup.SelectedIndex == 3 || LibraryItems.SelectedItem is not LibraryEntry entry) return;
        WithLibraryError(() =>
        {
            var result = DuplicateItemCore(entry.Path, AllowedLibraryDirectories());
            LibraryStatus.Text = result.Status;
            if (result.Ok) RefreshLibrary();
        });
    }

    internal static (bool Ok, string Status, string? CopyPath) DuplicateItemCore(string path, string[] allowedDirs)
    {
        if (!allowedDirs.Any(dir => IsPathInsideDirectory(dir, path)) || !File.Exists(path))
            return (false, "Refusing to duplicate an item outside the library directory.", null);
        var parentDir = Path.GetDirectoryName(path);
        if (string.IsNullOrEmpty(parentDir))
            return (false, "Invalid library directory.", null);
        var source = JsonNode.Parse(File.ReadAllText(path))?.AsObject();
        if (source is null)
            return (false, "Could not parse the selected item.", null);
        var copy = source.DeepClone().AsObject();
        var origName = source["name"]?.ToString() ?? "item";
        var copyName = $"{origName} copy";
        if (copyName.Length > 80) copyName = copyName[..80];
        copy["name"] = copyName;

        string targetPath;
        if (Path.GetFileName(parentDir).Equals("flows", StringComparison.OrdinalIgnoreCase))
        {
            var baseSlug = Regex.Replace(copyName.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
            if (baseSlug.Length == 0) baseSlug = "workflow-copy";
            var slug = baseSlug[..Math.Min(64, baseSlug.Length)];
            var counter = 2;
            targetPath = Path.Combine(parentDir, slug + ".json");
            while (File.Exists(targetPath))
            {
                slug = $"{baseSlug[..Math.Min(56, baseSlug.Length)]}-{counter++}";
                targetPath = Path.Combine(parentDir, slug + ".json");
            }
            copy["id"] = slug;
            copy["updated"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }
        else
        {
            var newId = Guid.NewGuid().ToString();
            copy["id"] = newId;
            if (copy.ContainsKey("enabled") || Path.GetFileName(parentDir) is "scripts" or "watches")
                copy["enabled"] = false;
            targetPath = Path.Combine(parentDir, newId + ".json");
        }
        if (!IsPathInsideDirectory(parentDir, targetPath))
            return (false, "Invalid destination path.", null);
        WriteEntry(targetPath, copy, replace: false);
        return (true, $"Duplicated as {copyName}.", targetPath);
    }

    private void DeleteItem(object sender, RoutedEventArgs e)
    {
        if (LibraryItems.SelectedItem is not LibraryEntry entry) return;
        if (!AllowedLibraryDirectories().Any(dir => IsPathInsideDirectory(dir, entry.Path)))
        {
            LibraryStatus.Text = "Refusing to delete an item outside the library directory.";
            return;
        }
        RequestConfirm($"Delete {entry.Label}?", () =>
        {
            WithLibraryError(() =>
            {
                if (!AllowedLibraryDirectories().Any(dir => IsPathInsideDirectory(dir, entry.Path)))
                    throw new InvalidOperationException("Invalid library path.");
                File.Delete(entry.Path);
                previewedRevisions.Remove(entry.Path);
                RefreshLibrary();
            });
            return Task.CompletedTask;
        });
    }

    internal static async Task<(bool Ok, string Status, string? PreviewText, string? PreviewHash)> PreviewBundleCore(
        string bundleJson, string home,
        Func<string[], string?, Task<(int ExitCode, string Stdout, string Stderr)>>? cliRunner = null)
    {
        JsonObject? bundleObj;
        try { bundleObj = JsonNode.Parse(bundleJson)?.AsObject(); }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        { return (false, "Invalid JSON library bundle.", null, null); }
        if (bundleObj is null) return (false, "Invalid JSON library bundle.", null, null);
        var payload = new JsonObject { ["bundle"] = bundleObj }.ToJsonString();
        try
        {
            var run = cliRunner ?? ((args, stdin) => RunHostCli(args, stdin, home));
            var res = await run(["library-preview"], payload);
            if (res.ExitCode != 0)
            {
                var err = string.IsNullOrWhiteSpace(res.Stderr) ? "The bundle failed validation." : res.Stderr.Trim();
                return (false, err[..Math.Min(280, err.Length)], null, null);
            }
            var parsed = JsonNode.Parse(res.Stdout)?.AsObject();
            var previewHash = parsed?["previewHash"]?.ToString();
            var items = parsed?["items"] as JsonArray;
            if (parsed is null || string.IsNullOrWhiteSpace(previewHash) || items is null)
                return (false, "Could not preview this library bundle.", null, null);
            var lines = new List<string>
            {
                $"Bundle preview · {items.Count} item(s) · Hash: {previewHash}"
            };
            foreach (var item in items.OfType<JsonObject>())
            {
                var kind = item["kind"]?.ToString() ?? "?";
                var name = item["name"]?.ToString() ?? "?";
                var valid = item["valid"]?.GetValue<bool>() == true;
                if (!valid)
                {
                    lines.Add($"- [INVALID {kind}] {name}: {item["reason"]?.ToString() ?? "invalid"}");
                    continue;
                }
                var where = item["origin"]?.ToString() ?? item["site"]?.ToString() ?? item["app"]?.ToString() ?? "N/A";
                var actions = item["actions"] is JsonArray actArr
                    ? string.Join(", ", actArr.Select(a => a?.ToString()).Where(s => !string.IsNullOrEmpty(s)))
                    : "";
                var inputs = item["inputs"] is JsonArray inArr
                    ? string.Join(", ", inArr.Select(a => a?.ToString()).Where(s => !string.IsNullOrEmpty(s)))
                    : "";
                var flags = new List<string>();
                if (item["duplicate"]?.GetValue<bool>() == true) flags.Add("duplicate");
                if (item["conflict"]?.GetValue<bool>() == true) flags.Add("conflict");
                if (item["enabledAfterImport"]?.GetValue<bool>() == false) flags.Add("lands disabled");
                var flagText = flags.Count > 0 ? $" [{string.Join(", ", flags)}]" : "";
                lines.Add($"- [{kind}] {name} · {where} · actions: {(actions.Length > 0 ? actions : "none")} · inputs: {(inputs.Length > 0 ? inputs : "none")}{flagText}");
            }
            var hasValid = items.OfType<JsonObject>().Any(i => i["valid"]?.GetValue<bool>() == true);
            if (!hasValid)
                return (false, "This bundle contains no valid items to import.", string.Join(Environment.NewLine, lines), null);
            return (true, "Review the bundle preview, then confirm to import.", string.Join(Environment.NewLine, lines), previewHash);
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or JsonException or OperationCanceledException or System.ComponentModel.Win32Exception)
        {
            return (false, "Could not preview bundle: Wintether host validation is unavailable.", null, null);
        }
    }

    internal static async Task<(bool Ok, string Status)> ImportBundleCore(
        string bundleJson, string? expectedPreviewHash, string home,
        Func<string[], string?, Task<(int ExitCode, string Stdout, string Stderr)>>? cliRunner = null)
    {
        JsonObject? bundleObj;
        try { bundleObj = JsonNode.Parse(bundleJson)?.AsObject(); }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        { return (false, "Invalid JSON library bundle."); }
        if (bundleObj is null) return (false, "Invalid JSON library bundle.");
        var payloadObj = new JsonObject { ["bundle"] = bundleObj };
        if (!string.IsNullOrWhiteSpace(expectedPreviewHash))
            payloadObj["expected_preview_hash"] = expectedPreviewHash;
        try
        {
            var run = cliRunner ?? ((args, stdin) => RunHostCli(args, stdin, home));
            var res = await run(["library-import"], payloadObj.ToJsonString());
            if (res.ExitCode != 0)
            {
                var err = string.IsNullOrWhiteSpace(res.Stderr) ? "Could not import library bundle." : res.Stderr.Trim();
                return (false, err[..Math.Min(280, err.Length)]);
            }
            var summary = JsonNode.Parse(res.Stdout)?.AsObject();
            if (summary is null) return (false, "Could not read import summary.");
            var flows = summary["flows"]?.GetValue<int>() ?? 0;
            var scripts = summary["scripts"]?.GetValue<int>() ?? 0;
            var watches = summary["watches"]?.GetValue<int>() ?? 0;
            var routines = summary["desktopRoutines"]?.GetValue<int>() ?? 0;
            var skipped = (summary["skipped"] as JsonArray)?.Count ?? 0;
            return (true, $"Imported {flows} flow(s), {scripts} script(s), {watches} watcher(s), {routines} routine(s) ({skipped} skipped). Scripts and watchers landed disabled.");
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or JsonException or OperationCanceledException or System.ComponentModel.Win32Exception)
        {
            return (false, "Could not import bundle: Wintether host runtime is unavailable.");
        }
    }

    private static async Task<(int ExitCode, string Stdout, string Stderr)> RunHostCli(string[] args, string? stdin, string home)
    {
        var basePath = AppContext.BaseDirectory;
        var nodeExe = Path.Combine(basePath, "node.exe");
        var hostCli = Path.GetFullPath(Path.Combine(basePath, "..", "host", "wintether.js"));
        if (!File.Exists(nodeExe) || !File.Exists(hostCli))
            throw new FileNotFoundException("Wintether host CLI is unavailable.");
        var start = new ProcessStartInfo(nodeExe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.ArgumentList.Add(hostCli);
        foreach (var arg in args) start.ArgumentList.Add(arg);
        start.Environment["WINTETHER_HOME"] = home;
        using var child = Process.Start(start) ?? throw new InvalidOperationException();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        try
        {
            var stdout = child.StandardOutput.ReadToEndAsync(timeout.Token);
            var stderr = child.StandardError.ReadToEndAsync(timeout.Token);
            if (stdin != null) await child.StandardInput.WriteAsync(stdin.AsMemory(), timeout.Token);
            child.StandardInput.Close();
            await child.WaitForExitAsync(timeout.Token);
            return (child.ExitCode, await stdout, await stderr);
        }
        catch (OperationCanceledException)
        {
            if (!child.HasExited) child.Kill();
            throw;
        }
    }

    private void PublishItem(object sender, RoutedEventArgs e)
    {
        if (LibraryGroup.SelectedIndex != 0 || LibraryItems.SelectedItem is not LibraryEntry entry) return;
        JsonObject current;
        string account;
        bool publishingEnabled;
        try
        {
            current = ReadSettings();
            account = current["gistAccount"]?.ToString() ?? "";
            publishingEnabled = current["gistEnabled"]?.GetValue<bool>() == true;
        }
        catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidOperationException)
        { LibraryStatus.Text = "Could not read Settings."; return; }
        if (!publishingEnabled || string.IsNullOrWhiteSpace(account))
        {
            LibraryStatus.Text = "Enable Gist publishing and add an account in Settings.";
            return;
        }
        RequestConfirm($"Publish {ExportName(entry)} to GitHub as {account}? Anyone with the link can view it.", async () =>
        {
            var (outcome, status) = await PublishItemCore(current, ExportName(entry), ExportContent(entry), _ => Task.FromResult(true));
            LibraryStatus.Text = status;
            if (outcome == "published") Play("paid");
        });
    }

    internal static async Task<(string Outcome, string Status)> PublishItemCore(
        JsonObject settings, string fileName, string content,
        Func<string, Task<bool>> confirm,
        Func<string[], string?, Task<string>>? ghRunner = null)
    {
        var account = settings["gistAccount"]?.ToString() ?? "";
        var publishingEnabled = settings["gistEnabled"]?.GetValue<bool>() == true;
        if (!publishingEnabled || string.IsNullOrWhiteSpace(account))
            return ("disabled", "Enable Gist publishing and add an account in Settings.");
        if (!await confirm($"Publish {fileName} to GitHub as {account}? Anyone with the link can view it."))
            return ("cancelled", "Publishing cancelled.");
        var runGh = ghRunner ?? RunGh;
        try
        {
            var login = await runGh(["api", "--hostname", "github.com", "user", "--jq", ".login"], null);
            if (!string.Equals(login, account, StringComparison.OrdinalIgnoreCase))
                return ("account-mismatch", "The active GitHub CLI account does not match Settings.");
            var result = await runGh(["gist", "create", "-f", fileName, "-"], content);
            return ("published", result);
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or System.ComponentModel.Win32Exception or
            OperationCanceledException or System.Text.Json.JsonException)
        {
            return ("failed", "Publishing failed. Verify GitHub CLI is installed and signed in with Gist access.");
        }
    }

    private static async Task<string> RunGh(string[] args, string? input = null)
    {
        var start = new ProcessStartInfo("gh.exe") { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, RedirectStandardOutput = true, RedirectStandardInput = true };
        start.Environment["GH_HOST"] = "github.com";
        start.Environment["GH_PROMPT_DISABLED"] = "1";
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var child = Process.Start(start) ?? throw new InvalidOperationException();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        try
        {
            var output = child.StandardOutput.ReadToEndAsync(timeout.Token);
            var errors = child.StandardError.ReadToEndAsync(timeout.Token);
            if (input != null) await child.StandardInput.WriteAsync(input.AsMemory(), timeout.Token);
            child.StandardInput.Close();
            await child.WaitForExitAsync(timeout.Token);
            await errors;
            if (child.ExitCode != 0) throw new InvalidOperationException();
            return (await output).Trim();
        }
        catch (OperationCanceledException) { if (!child.HasExited) child.Kill(); throw; }
    }

    private static void WriteEntry(string path, JsonObject data, bool replace)
    {
        var temporary = path + "." + Guid.NewGuid() + ".tmp";
        try { File.WriteAllText(temporary, data.ToJsonString()); File.Move(temporary, path, replace); }
        finally { File.Delete(temporary); }
    }

    private void WithLibraryError(Action action)
    {
        try { action(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException or System.Text.Json.JsonException)
        { LibraryStatus.Text = "Could not update the selected item."; }
    }

    private static bool TryNotificationUri(string server, string topic, out Uri? target)
    {
        target = null;
        if (!Regex.IsMatch(topic, @"\A[A-Za-z0-9_-]{1,64}\z") ||
            !Uri.TryCreate(server, UriKind.Absolute, out var origin) ||
            origin.Scheme != "https" || origin.UserInfo.Length != 0 || origin.Query.Length != 0 || origin.Fragment.Length != 0)
            return false;
        target = new Uri(origin.AbsoluteUri.TrimEnd('/') + "/" + topic);
        return true;
    }

    internal async Task NotifyExternal(int count)
    {
        try
        {
            var settings = ReadSettings();
            var (_, status) = await NotifyExternalCore(settings, count);
            if (status != null) LibraryStatus.Text = status;
        }
        catch (Exception error) when (error is IOException or System.Text.Json.JsonException)
        { LibraryStatus.Text = "Could not reach the configured ntfy server."; }
    }

    internal static async Task<(string Outcome, string? Status)> NotifyExternalCore(
        JsonObject settings, int count, HttpMessageHandler? handler = null)
    {
        try
        {
            if (settings["ntfyEnabled"]?.GetValue<bool>() != true)
                return ("disabled", null);
            if (!TryNotificationUri(settings["ntfyServer"]?.ToString() ?? "", settings["ntfyTopic"]?.ToString() ?? "", out var target))
                return ("invalid", null);
            using var message = new StringContent($"{count} Wintether watcher alert(s). Open Wintether for details.");
            using var client = handler is null ? null : new HttpClient(handler, disposeHandler: false) { Timeout = TimeSpan.FromSeconds(5) };
            using var response = await (client is null ? Notifications.PostAsync(target, message) : client.PostAsync(target, message));
            if (!response.IsSuccessStatusCode)
                return ("failed", "The ntfy server rejected a watcher notification.");
            return ("sent", null);
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or IOException or System.Text.Json.JsonException)
        {
            return ("failed", "Could not reach the configured ntfy server.");
        }
    }
}

using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using Wintether;

namespace Wintether.Tests;

internal sealed class FakeSoundSink : ISoundSink
{
    public List<byte[]> Waves { get; } = [];
    public Exception? ThrowOnPlay { get; set; }

    public void PlayWave(byte[] wave)
    {
        if (ThrowOnPlay is not null) throw ThrowOnPlay;
        Waves.Add(wave);
    }
}

internal sealed class FakeHttpHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> responder;
    public List<(HttpMethod Method, Uri? Uri, string Body)> Requests { get; } = [];

    public FakeHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        this.responder = responder;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
        Requests.Add((request.Method, request.RequestUri, body));
        return responder(request);
    }
}

internal static class Program
{
    private static int failures;

    private static void Assert(bool condition, string message)
    {
        if (!condition)
            throw new InvalidOperationException("Assertion failed: " + message);
    }

    private static async Task RunTest(string name, Func<Task> body)
    {
        try
        {
            await body();
            Console.WriteLine($"ok - {name}");
        }
        catch (Exception ex)
        {
            failures++;
            Console.Error.WriteLine($"not ok - {name}: {ex.Message}");
        }
    }

    public static async Task<int> Main()
    {
        await RunTest("Control center reanchors after a simulated monitor removal", () =>
        {
            var removed = "Secondary";
            var fallbackCalls = 0;
            string Foreground()
            {
                fallbackCalls++;
                return "Primary";
            }

            var before = ActivityWindow.ResolvePopupMonitor(
                new[] { "Primary", removed }, removed, monitor => monitor, Foreground);
            Assert(before == removed && fallbackCalls == 0, "keep the anchor while it is connected");
            var after = ActivityWindow.ResolvePopupMonitor(
                new[] { "Primary" }, removed, monitor => monitor, Foreground);
            Assert(after == "Primary" && fallbackCalls == 1, "reanchor once to the foreground monitor");

            var area = new System.Drawing.Rectangle(-800, 0, 800, 600);
            var normal = ActivityWindow.PopupPosition(area, 320, 300, 1.25, 1.25);
            Assert(normal.X >= area.Left && normal.X + 400 <= area.Right, "keep the popup on a negative-coordinate display");
            Assert(normal.Y >= area.Top && normal.Y + 375 <= area.Bottom, "keep the popup inside the new work area");
            var oversized = ActivityWindow.PopupPosition(area, 900, 700, 1.25, 1.25);
            Assert(oversized.X == area.Left && oversized.Y == area.Top, "clamp an older, oversized layout after the change");
            return Task.CompletedTask;
        });

        await RunTest("5D SoundPlayer dedupe, volume=0, force, WAV header, ExternalException", () =>
        {
            long now = 1000;
            var sink = new FakeSoundSink();
            using var player = new SoundPlayer(sink, () => now);
            Assert(player.Names.Length >= 20, $"expected >= 20 sounds, got {player.Names.Length}");

            player.Play("beacon", 65);
            now += 500;
            player.Play("beacon", 65); // deduped (<1000ms)
            Assert(sink.Waves.Count == 1, $"expected 1 wave during 1000ms window, got {sink.Waves.Count}");

            now += 500; // +1000ms total
            player.Play("beacon", 65);
            Assert(sink.Waves.Count == 2, $"expected 2nd wave after 1000ms, got {sink.Waves.Count}");

            player.Play("tick", 65);
            now += 100;
            player.Play("tick", 65); // deduped (<250ms)
            now += 160;
            player.Play("tick", 65); // allowed (>=250ms)
            Assert(sink.Waves.Count == 4, $"expected 4 waves after tick window, got {sink.Waves.Count}");

            player.Play("beacon", 0); // silent at level 0
            player.Play("does-not-exist", 65);
            Assert(sink.Waves.Count == 4, "level 0 and unknown sound stay silent");

            player.Play("beacon", 65, force: true); // bypasses dedupe
            Assert(sink.Waves.Count == 5, "force bypasses dedupe window");

            var wave = sink.Waves[0];
            Assert(Encoding.ASCII.GetString(wave, 0, 4) == "RIFF", "WAV starts with RIFF");
            Assert(Encoding.ASCII.GetString(wave, 8, 8) == "WAVEfmt ", "WAV has WAVEfmt header");

            sink.ThrowOnPlay = new ExternalException("no audio device");
            player.Play("paid", 65, force: true); // must not throw
            return Task.CompletedTask;
        });

        await RunTest("5E PublishItemCore gates: disabled, cancel, mismatch, success, failure+retry", async () =>
        {
            var ghCalls = new List<string[]>();
            Task<string> OkGh(string[] args, string? input)
            {
                ghCalls.Add(args);
                return Task.FromResult(args.Contains("user") ? "Stub-User" : "https://gist.example.invalid/1");
            }

            var disabled = await ActivityWindow.PublishItemCore(new JsonObject(), "a.user.js", "code", _ => Task.FromResult(true), OkGh);
            Assert(disabled.Outcome == "disabled" && ghCalls.Count == 0, "disabled makes 0 gh calls");

            var settings = new JsonObject { ["gistEnabled"] = true, ["gistAccount"] = "Stub-User" };
            var cancelled = await ActivityWindow.PublishItemCore(settings, "a.user.js", "code", _ => Task.FromResult(false), OkGh);
            Assert(cancelled.Outcome == "cancelled" && ghCalls.Count == 0, "cancelled makes 0 gh calls");

            var mismatch = await ActivityWindow.PublishItemCore(settings, "a.user.js", "code", _ => Task.FromResult(true),
                (args, _) =>
                {
                    ghCalls.Add(args);
                    return Task.FromResult("other-user");
                });
            Assert(mismatch.Outcome == "account-mismatch" && ghCalls.Count == 1, "mismatch stops before gist create");

            ghCalls.Clear();
            var ok = await ActivityWindow.PublishItemCore(settings, "a.user.js", "code", _ => Task.FromResult(true), OkGh);
            Assert(ok.Outcome == "published" && ok.Status == "https://gist.example.invalid/1" && ghCalls.Count == 2, "published runs login + create");

            ghCalls.Clear();
            var fail = await ActivityWindow.PublishItemCore(settings, "a.user.js", "code", _ => Task.FromResult(true),
                (args, _) =>
                {
                    ghCalls.Add(args);
                    if (args.Contains("gist")) throw new InvalidOperationException("gh failed");
                    return Task.FromResult("Stub-User");
                });
            Assert(fail.Outcome == "failed" && ghCalls.Count == 2, "failure reported cleanly");
        });

        await RunTest("5E NotifyExternalCore gates: disabled, invalid URI, sent, failed without retry", async () =>
        {
            var handler = new FakeHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.OK));
            Assert((await ActivityWindow.NotifyExternalCore(new JsonObject(), 1, handler)).Outcome == "disabled", "disabled");
            Assert(handler.Requests.Count == 0, "disabled sends nothing");

            var httpUri = new JsonObject { ["ntfyEnabled"] = true, ["ntfyServer"] = "http://ntfy.sh", ["ntfyTopic"] = "t1" };
            Assert((await ActivityWindow.NotifyExternalCore(httpUri, 1, handler)).Outcome == "invalid", "rejects http");
            var userInfoUri = new JsonObject { ["ntfyEnabled"] = true, ["ntfyServer"] = "https://u@ntfy.sh", ["ntfyTopic"] = "t1" };
            Assert((await ActivityWindow.NotifyExternalCore(userInfoUri, 1, handler)).Outcome == "invalid", "rejects userinfo");
            var badTopic = new JsonObject { ["ntfyEnabled"] = true, ["ntfyServer"] = "https://ntfy.sh", ["ntfyTopic"] = "bad topic!" };
            Assert((await ActivityWindow.NotifyExternalCore(badTopic, 1, handler)).Outcome == "invalid", "rejects bad topic");
            Assert(handler.Requests.Count == 0, "invalid URIs send nothing");

            var valid = new JsonObject { ["ntfyEnabled"] = true, ["ntfyServer"] = "https://ntfy.sh", ["ntfyTopic"] = "t1" };
            var sent = await ActivityWindow.NotifyExternalCore(valid, 2, handler);
            Assert(sent.Outcome == "sent" && handler.Requests.Count == 1, "valid sends once");
            Assert(handler.Requests[0].Uri?.AbsoluteUri == "https://ntfy.sh/t1", "exact URI");
            Assert(handler.Requests[0].Body.Contains("2 Wintether watcher alert(s)"), "body includes alert count");

            var failHandler = new FakeHttpHandler(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
            var failed = await ActivityWindow.NotifyExternalCore(valid, 1, failHandler);
            Assert(failed.Outcome == "failed" && failHandler.Requests.Count == 1, "failed does not retry");
        });

        await RunTest("6B BuildPreviewTextCore, ToggleScriptCore, DuplicateItemCore & path containment", () =>
        {
            var temp = Path.Combine(Path.GetTempPath(), "wintether-tray-tests-" + Guid.NewGuid().ToString("N"));
            var scriptsDir = Path.Combine(temp, "library", "scripts");
            var outsideFile = Path.Combine(temp, "evil.json");
            Directory.CreateDirectory(scriptsDir);
            try
            {
                var id = Guid.NewGuid().ToString();
                var scriptPath = Path.Combine(scriptsDir, id + ".json");
                var scriptObj = new JsonObject
                {
                    ["id"] = id,
                    ["name"] = "Test Script",
                    ["origin"] = "https://example.com",
                    ["kind"] = "javascript",
                    ["code"] = "console.log(1);",
                    ["enabled"] = false
                };
                File.WriteAllText(scriptPath, scriptObj.ToJsonString());
                File.WriteAllText(outsideFile, scriptObj.ToJsonString());

                Assert(!ActivityWindow.IsPathInsideDirectory(scriptsDir, outsideFile), "outside path rejected");
                Assert(!ActivityWindow.IsPathInsideDirectory(scriptsDir, Path.Combine(scriptsDir, "..", "..", "evil.json")), "traversal rejected");
                Assert(ActivityWindow.IsPathInsideDirectory(scriptsDir, scriptPath), "contained path accepted");

                var raw = File.ReadAllText(scriptPath);
                var previewText = ActivityWindow.BuildPreviewTextCore(scriptObj, raw);
                var rev = ActivityWindow.ComputeRevision(raw);
                Assert(previewText.IndexOf("Origin / Site: https://example.com", StringComparison.Ordinal) <
                       previewText.IndexOf("console.log(1);", StringComparison.Ordinal), "metadata precedes code");
                Assert(previewText.Contains("Actions / Kind: javascript"), "shows kind");
                Assert(previewText.Contains("Enabled: false"), "shows enabled state");
                Assert(previewText.Contains("Revision: " + rev), "shows sha256 revision");

                // Unpreviewed toggle refused
                var unpreviewed = ActivityWindow.ToggleScriptCore(scriptPath, scriptsDir, null);
                Assert(!unpreviewed.Ok, "toggle without preview refused");

                // Outside path refused
                var outsideToggle = ActivityWindow.ToggleScriptCore(outsideFile, scriptsDir, ActivityWindow.ComputeRevision(File.ReadAllText(outsideFile)));
                Assert(!outsideToggle.Ok, "toggle outside scriptsDir refused");

                // Stale revision refused
                var stale = ActivityWindow.ToggleScriptCore(scriptPath, scriptsDir, new string('0', 64));
                Assert(!stale.Ok, "stale revision refused");

                // Invalid origin refused
                var badOriginObj = JsonNode.Parse(raw)!.AsObject();
                badOriginObj["origin"] = "file:///etc/passwd";
                var badRaw = badOriginObj.ToJsonString();
                File.WriteAllText(scriptPath, badRaw);
                var badOrigin = ActivityWindow.ToggleScriptCore(scriptPath, scriptsDir, ActivityWindow.ComputeRevision(badRaw));
                Assert(!badOrigin.Ok, "non-http(s) origin refused");

                // Userinfo origin refused
                badOriginObj["origin"] = "https://user:pass@example.com";
                var userInfoRaw = badOriginObj.ToJsonString();
                File.WriteAllText(scriptPath, userInfoRaw);
                var userInfoRes = ActivityWindow.ToggleScriptCore(scriptPath, scriptsDir, ActivityWindow.ComputeRevision(userInfoRaw));
                Assert(!userInfoRes.Ok, "userinfo origin refused");

                // Restore valid origin and toggle with current previewedRevision -> succeeds
                File.WriteAllText(scriptPath, raw);
                var toggled = ActivityWindow.ToggleScriptCore(scriptPath, scriptsDir, rev);
                Assert(toggled.Ok && toggled.Updated?["enabled"]?.GetValue<bool>() == true, "valid toggle enables script");

                // DuplicateItemCore creates disabled copy and refuses outside dir
                var dupOutside = ActivityWindow.DuplicateItemCore(outsideFile, [scriptsDir]);
                Assert(!dupOutside.Ok, "duplicate outside allowed dirs refused");

                var dup = ActivityWindow.DuplicateItemCore(scriptPath, [scriptsDir]);
                Assert(dup.Ok && dup.CopyPath is not null && File.Exists(dup.CopyPath), "duplicate created file");
                var copyObj = JsonNode.Parse(File.ReadAllText(dup.CopyPath!))!.AsObject();
                Assert(copyObj["id"]?.ToString() != id, "duplicate gets new id");
                Assert(copyObj["name"]?.ToString() == "Test Script copy", "duplicate appends copy");
                Assert(copyObj["enabled"]?.GetValue<bool>() == false, "duplicate lands disabled");
            }
            finally
            {
                if (Directory.Exists(temp)) Directory.Delete(temp, true);
            }
            return Task.CompletedTask;
        });

        await RunTest("6B PreviewBundleCore & ImportBundleCore structural refusal and CLI bridge", async () =>
        {
            var badJson = await ActivityWindow.PreviewBundleCore("{not json", Path.GetTempPath(), (_, _) =>
                throw new InvalidOperationException("runner should not be called"));
            Assert(!badJson.Ok, "invalid JSON refused before CLI");

            var missingCli = await ActivityWindow.PreviewBundleCore("{\"format\":1}", Path.GetTempPath(), (_, _) =>
                Task.FromResult((1, "", "Unsupported")));
            Assert(!missingCli.Ok, "CLI error refuses safely");

            var previewJson = new JsonObject
            {
                ["format"] = 1,
                ["previewHash"] = new string('a', 64),
                ["valid"] = true,
                ["conflicts"] = 0,
                ["items"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["kind"] = "script",
                        ["name"] = "Demo",
                        ["valid"] = true,
                        ["origin"] = "https://example.com",
                        ["actions"] = new JsonArray("javascript"),
                        ["inputs"] = new JsonArray(),
                        ["enabledAfterImport"] = false
                    }
                }
            }.ToJsonString();

            var preview = await ActivityWindow.PreviewBundleCore("{\"format\":1,\"scripts\":[]}", Path.GetTempPath(),
                (args, _) => Task.FromResult((0, previewJson, "")));
            Assert(preview.Ok && preview.PreviewHash == new string('a', 64), "preview extracts hash");
            Assert(preview.PreviewText!.Contains("https://example.com") && preview.PreviewText.Contains("lands disabled"), "preview text formatted");

            string? capturedStdin = null;
            var imported = await ActivityWindow.ImportBundleCore("{\"format\":1,\"scripts\":[]}", preview.PreviewHash, Path.GetTempPath(),
                (args, stdin) =>
                {
                    capturedStdin = stdin;
                    return Task.FromResult((0, "{\"flows\":0,\"scripts\":1,\"watches\":0,\"desktopRoutines\":0,\"skipped\":[]}", ""));
                });
            Assert(imported.Ok && imported.Status.Contains("1 script(s)"), "import summary formatted");
            Assert(capturedStdin!.Contains("expected_preview_hash"), "expected_preview_hash forwarded to host CLI");
        });

        await RunTest("Control center theme resolution, animation gating, and StateBadge High Contrast refresh", () =>
        {
            Assert(ActivityWindow.ResolveThemeMode("Light", false, false) == ActivityWindow.PopupThemeMode.Light, "explicit Light theme");
            Assert(ActivityWindow.ResolveThemeMode("Dark", false, true) == ActivityWindow.PopupThemeMode.Dark, "explicit Dark theme");
            Assert(ActivityWindow.ResolveThemeMode("System", false, true) == ActivityWindow.PopupThemeMode.Light, "System theme follows light OS");
            Assert(ActivityWindow.ResolveThemeMode("System", false, false) == ActivityWindow.PopupThemeMode.Dark, "System theme follows dark OS");
            Assert(ActivityWindow.ResolveThemeMode("Light", true, true) == ActivityWindow.PopupThemeMode.HighContrast, "HighContrast overrides Light");
            Assert(ActivityWindow.ResolveThemeMode("Dark", true, false) == ActivityWindow.PopupThemeMode.HighContrast, "HighContrast overrides Dark");
            Assert(ActivityWindow.ResolveThemeMode("System", true, true) == ActivityWindow.PopupThemeMode.HighContrast, "HighContrast overrides System");

            Assert(ActivityWindow.ShouldAnimatePopup(true, true, false), "animation enabled when motion and OS animation are on and HC is off");
            Assert(!ActivityWindow.ShouldAnimatePopup(false, true, false), "animation disabled when motion is off");
            Assert(!ActivityWindow.ShouldAnimatePopup(true, false, false), "animation disabled when OS ClientAreaAnimation is off");
            Assert(!ActivityWindow.ShouldAnimatePopup(true, true, true), "animation disabled under High Contrast");

            Exception? staFailure = null;
            var sta = new Thread(() =>
            {
                try
                {
                    var resources = new System.Windows.ResourceDictionary();
                    ActivityWindow.ApplyThemeResources(resources, ActivityWindow.PopupThemeMode.HighContrast);
                    Assert(ReferenceEquals(resources["PopupSurface"], System.Windows.SystemColors.WindowBrush), "HC PopupSurface uses WindowBrush");
                    Assert(ReferenceEquals(resources["PopupCard"], System.Windows.SystemColors.ControlBrush), "HC PopupCard uses ControlBrush");
                    Assert(ReferenceEquals(resources["PopupText"], System.Windows.SystemColors.WindowTextBrush), "HC PopupText uses WindowTextBrush");
                    Assert(ReferenceEquals(resources["PopupAccent"], System.Windows.SystemColors.HighlightBrush), "HC PopupAccent uses HighlightBrush");
                    Assert(ReferenceEquals(resources["PopupOnAccent"], System.Windows.SystemColors.HighlightTextBrush), "HC PopupOnAccent uses HighlightTextBrush");

                    ActivityWindow.ApplyThemeResources(resources, ActivityWindow.PopupThemeMode.Light);
                    Assert(resources["PopupSurface"] is System.Windows.Media.LinearGradientBrush, "Light PopupSurface uses gradient");
                    Assert(((System.Windows.Media.SolidColorBrush)resources["PopupText"]!).Color.ToString() == "#FF171717", "Light PopupText color");

                    ActivityWindow.ApplyThemeResources(resources, ActivityWindow.PopupThemeMode.Dark);
                    Assert(((System.Windows.Media.SolidColorBrush)resources["PopupText"]!).Color.ToString() == "#FFF5F5F7", "Dark PopupText color");

                    var stateBadge = new System.Windows.Controls.Border();
                    var badgeGlyph = new System.Windows.Controls.TextBlock();

                    // Regression check: toggling High Contrast while BadgeGlyph.Text stays non-empty and identical ("!")
                    // must still refresh StateBadge.Background and BadgeGlyph.Foreground.
                    ActivityWindow.ApplyStateBadge(stateBadge, badgeGlyph, "Approval needed", highContrast: false);
                    Assert(stateBadge.Visibility == System.Windows.Visibility.Visible, "Approval badge visible");
                    Assert(badgeGlyph.Text == "!", "Approval glyph is !");
                    Assert(((System.Windows.Media.SolidColorBrush)stateBadge.Background).Color.ToString() == "#FFFF9F0A", "non-HC Approval badge background");
                    Assert(((System.Windows.Media.SolidColorBrush)badgeGlyph.Foreground).Color.ToString() == "#FF1C1C1E", "non-HC Approval badge foreground");

                    ActivityWindow.ApplyStateBadge(stateBadge, badgeGlyph, "Approval needed", highContrast: true);
                    Assert(badgeGlyph.Text == "!", "Approval glyph unchanged on HC entry");
                    Assert(ReferenceEquals(stateBadge.Background, System.Windows.SystemColors.HighlightBrush), "HC Approval badge background updates despite unchanged glyph");
                    Assert(ReferenceEquals(badgeGlyph.Foreground, System.Windows.SystemColors.HighlightTextBrush), "HC Approval badge foreground updates despite unchanged glyph");

                    ActivityWindow.ApplyStateBadge(stateBadge, badgeGlyph, "Needs attention", highContrast: true);
                    Assert(badgeGlyph.Text == "!", "Needs attention shares ! glyph");
                    Assert(ReferenceEquals(stateBadge.Background, System.Windows.SystemColors.HighlightBrush), "HC badge background stays HighlightBrush");

                    ActivityWindow.ApplyStateBadge(stateBadge, badgeGlyph, "Approval needed", highContrast: false);
                    Assert(badgeGlyph.Text == "!", "Approval glyph unchanged on HC exit");
                    Assert(((System.Windows.Media.SolidColorBrush)stateBadge.Background).Color.ToString() == "#FFFF9F0A", "Approval badge restores non-HC background on HC exit");
                    Assert(((System.Windows.Media.SolidColorBrush)badgeGlyph.Foreground).Color.ToString() == "#FF1C1C1E", "Approval badge restores non-HC foreground on HC exit");

                    var recordingHc = ActivityWindow.ResolveStateBadgeColors("Recording", highContrast: true);
                    Assert(recordingHc.Glyph == "●" && ReferenceEquals(recordingHc.Background, System.Windows.SystemColors.HighlightBrush), "Recording HC badge");
                    Assert(ReferenceEquals(ActivityWindow.ResolveStatusDotBrush("Working", highContrast: true), System.Windows.SystemColors.WindowTextBrush), "HC status dot uses WindowTextBrush");

                    ActivityWindow.ApplyStateBadge(stateBadge, badgeGlyph, "Idle", highContrast: true);
                    Assert(stateBadge.Visibility == System.Windows.Visibility.Collapsed && badgeGlyph.Text == "", "Idle hides StateBadge");
                }
                catch (Exception ex)
                {
                    staFailure = ex;
                }
            });
            sta.SetApartmentState(ApartmentState.STA);
            sta.Start();
            sta.Join();
            if (staFailure is not null)
                throw staFailure;
            return Task.CompletedTask;
        });

        Console.WriteLine($"tray.Tests finished with {failures} failure(s).");
        return failures == 0 ? 0 : 1;
    }
}

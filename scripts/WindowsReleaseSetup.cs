using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;

internal static class WindowsReleaseSetup
{
    private static int Main(string[] args)
    {
        foreach (string arg in args)
        {
            if (arg != "--no-setup" && arg != "--print" && arg != "--stage-only" && arg != "--preserve-clients")
            {
                Console.Error.WriteLine("Supported options: --no-setup, --print, --stage-only, --preserve-clients");
                return 2;
            }
        }

        string work = Path.Combine(Path.GetTempPath(), "WintetherSetup-" + Guid.NewGuid().ToString("N"));
        try
        {
            if (!Environment.Is64BitProcess) throw new PlatformNotSupportedException("Wintether requires Windows x64.");
            Directory.CreateDirectory(work);
            string archive = Path.Combine(work, "bundle.zip");
            using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("WintetherBundle"))
            using (FileStream output = File.Create(archive))
            {
                if (payload == null) throw new InvalidDataException("The Wintether bundle is missing.");
                payload.CopyTo(output);
            }

            string expanded = Path.Combine(work, "bundle");
            ZipFile.ExtractToDirectory(archive, expanded);
            string bundle = Path.Combine(expanded, "Wintether-1.0.0-windows-x64");
            string script = Path.Combine(bundle, "scripts", "install-wintether.mjs");
            var start = new ProcessStartInfo
            {
                FileName = Path.Combine(bundle, "runtime", "node.exe"),
                Arguments = "\"" + script + "\" " + String.Join(" ", args),
                UseShellExecute = false
            };
            using (Process installer = Process.Start(start))
            {
                installer.WaitForExit();
                return installer.ExitCode;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Wintether setup: " + error.Message);
            return 1;
        }
        finally
        {
            try { if (Directory.Exists(work)) Directory.Delete(work, true); }
            catch (IOException error) { Console.Error.WriteLine("Could not remove temporary setup files: " + error.Message); }
            catch (UnauthorizedAccessException error) { Console.Error.WriteLine("Could not remove temporary setup files: " + error.Message); }
        }
    }
}

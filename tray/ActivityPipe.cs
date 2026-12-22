using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Wintether;

internal sealed class ActivityPipe : IDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly System.Windows.Threading.Dispatcher dispatcher = System.Windows.Threading.Dispatcher.CurrentDispatcher;
    private readonly Action<int, JsonElement, Action<object>> receive;
    private readonly Action<int> leave;
    private int next;

    public ActivityPipe(string home, Action<int, JsonElement, Action<object>> receive, Action<int> leave)
    {
        this.receive = receive;
        this.leave = leave;
        _ = Listen(Name(home), stop.Token);
    }

    internal static string Name(string home)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(home.Replace('/', '\\').ToLowerInvariant())));
        return "Wintether-" + hash[..24].ToLowerInvariant();
    }

    internal static void ShowSettings(string home)
    {
        using var client = new NamedPipeClientStream(".", Name(home), PipeDirection.Out, PipeOptions.CurrentUserOnly);
        client.Connect(1500);
        using var writer = new StreamWriter(client);
        writer.WriteLine("{\"type\":\"settings\"}");
    }

    private async Task Listen(string name, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 8,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            try { await pipe.WaitForConnectionAsync(token).ConfigureAwait(false); }
            catch (OperationCanceledException) { pipe.Dispose(); return; }
            catch (IOException) { pipe.Dispose(); await Task.Delay(250).ConfigureAwait(false); continue; }
            _ = Handle(pipe, Interlocked.Increment(ref next), token);
        }
    }

    private async Task Handle(NamedPipeServerStream pipe, int key, CancellationToken token)
    {
        using (pipe)
        using (var reader = new StreamReader(pipe, Encoding.UTF8, leaveOpen: true))
        using (var writer = new StreamWriter(pipe, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true })
        {
            var writes = new SemaphoreSlim(1);
            try
            {
                while (await reader.ReadLineAsync(token).ConfigureAwait(false) is { } line)
                {
                    if (line.Length > 16384) break;
                    using var document = JsonDocument.Parse(line);
                    var message = document.RootElement.Clone();
                    _ = dispatcher.InvokeAsync(() => receive(key, message, payload => _ = Reply(payload)));
                }
            }
            catch (Exception error) when (error is IOException or OperationCanceledException or JsonException) { }
            finally { _ = dispatcher.InvokeAsync(() => leave(key)); }

            async Task Reply(object payload)
            {
                await writes.WaitAsync().ConfigureAwait(false);
                try { await writer.WriteLineAsync(JsonSerializer.Serialize(payload)).ConfigureAwait(false); }
                catch (Exception error) when (error is IOException or ObjectDisposedException) { }
                finally { writes.Release(); }
            }
        }
    }

    public void Dispose() => stop.Cancel();
}

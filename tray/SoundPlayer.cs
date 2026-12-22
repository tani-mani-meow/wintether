using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace Wintether;

internal interface ISoundSink
{
    void PlayWave(byte[] wave);
}

internal sealed class SystemSoundSink : ISoundSink, IDisposable
{
    private readonly System.Media.SoundPlayer player = new();
    private MemoryStream? stream;

    public void PlayWave(byte[] wave)
    {
        player.Stop();
        stream?.Dispose();
        stream = new MemoryStream(wave, writable: false);
        player.Stream = stream;
        player.Play();
    }

    public void Dispose()
    {
        player.Dispose();
        stream?.Dispose();
    }
}

internal sealed class SoundPlayer : IDisposable
{
    private const int Rate = 44100;
    private readonly Dictionary<string, JsonElement> notes;
    private readonly Dictionary<(string, int), byte[]> cache = [];
    private readonly ISoundSink sink;
    private readonly Func<long> clock;
    // Last dispatch time per sound name. Progress updates can repeat the
    // same cue many times; each event may only fire once per window.
    private readonly Dictionary<string, long> lastPlayed = [];

    public SoundPlayer() : this(new SystemSoundSink(), () => Environment.TickCount64) { }

    internal SoundPlayer(ISoundSink sink) : this(sink, () => Environment.TickCount64) { }

    internal SoundPlayer(ISoundSink sink, Func<long> clock)
    {
        this.sink = sink;
        this.clock = clock;
        using var resource = typeof(SoundPlayer).Assembly.GetManifestResourceStream("Wintether.sounds.json")!;
        notes = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(resource)!;
    }

    public string[] Names => notes.Keys.OrderBy(key => key).ToArray();

    public void Play(string name, double volume, bool force = false)
    {
        var level = (int)Math.Clamp(Math.Round(volume), 0, 100);
        if (level == 0 || !notes.TryGetValue(name, out var score)) return;
        if (!force)
        {
            var now = clock();
            var window = name == "tick" ? 250 : 1000;
            if (lastPlayed.TryGetValue(name, out var last) && now - last < window) return;
            lastPlayed[name] = now;
        }
        try
        {
            if (!cache.TryGetValue((name, level), out var wave))
            {
                wave = Render(score, level / 100.0, name == "tick");
                if (cache.Count >= 100) cache.Clear();
                cache[(name, level)] = wave;
            }
            sink.PlayWave(wave);
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or TimeoutException
            or ObjectDisposedException or ExternalException) { }
    }

    private static byte[] Render(JsonElement score, double volume, bool tick)
    {
        static double Number(JsonElement note, string key, double fallback = 0) =>
            note.TryGetProperty(key, out var value) ? value.GetDouble() : fallback;
        static string Kind(JsonElement note, string key) =>
            note.TryGetProperty(key, out var value) ? value.GetString() ?? "" : "";
        static int Samples(double ms) => (int)Math.Ceiling(ms * Rate / 1000);
        var mix = new double[Samples(score.EnumerateArray().Max(n => Number(n, "ms") + Number(n, "at")) + 20)];
        foreach (var note in score.EnumerateArray())
        {
            var start = Samples(Number(note, "at"));
            var duration = Samples(Number(note, "ms"));
            var attack = Math.Clamp(Samples(Number(note, "atk", 4)), 1, duration * .6);
            var glide = Math.Max(1, Samples(Number(note, "glide", Number(note, "ms"))));
            var hz = Number(note, "hz");
            var endHz = Number(note, "to", hz);
            var gain = Number(note, "gain", .05) * volume * (tick ? .55 : 1);
            var shape = Kind(note, "wave");
            var noise = Kind(note, "noise") is not "";
            var cutoff = Number(note, "cut");
            double phase = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0;
            var random = new Random(2048);
            for (var i = 0; i < duration; i++)
            {
                var frequency = hz * Math.Pow(endHz / hz, Math.Min(1, (double)i / glide)) * (tick ? 1.5 : 1);
                phase += frequency / Rate;
                var signal = noise ? random.NextDouble() * 2 - 1 : shape switch
                {
                    "triangle" => 2 / Math.PI * Math.Asin(Math.Sin(2 * Math.PI * phase)),
                    "square" => Math.Sin(2 * Math.PI * phase) >= 0 ? 1 : -1,
                    _ => Math.Sin(2 * Math.PI * phase)
                };
                var lowPass = noise ? frequency : cutoff;
                if (lowPass > 0)
                {
                    var omega = 2 * Math.PI * lowPass / Rate;
                    var alpha = Math.Sin(omega) / (2 * Math.Pow(10, Number(note, "q", 1) / 20));
                    var cos = Math.Cos(omega);
                    var b = (1 - cos) / 2;
                    var output = (b * (signal + 2 * x1 + x2) + 2 * cos * y1 - (1 - alpha) * y2) / (1 + alpha);
                    x2 = x1; x1 = signal;
                    y2 = y1; y1 = output;
                    signal = output;
                }
                var fraction = i < attack ? i / attack : (duration - i) / (duration - attack);
                var envelope = .0001 * Math.Pow(Math.Max(.0001, gain) / .0001, fraction);
                mix[start + i] += signal * envelope;
            }
        }
        using var outputWave = new MemoryStream();
        using var writer = new BinaryWriter(outputWave, Encoding.ASCII);
        var bytes = mix.Length * sizeof(short);
        writer.Write("RIFF"u8); writer.Write(36 + bytes); writer.Write("WAVEfmt "u8);
        writer.Write(16); writer.Write((short)1); writer.Write((short)1); writer.Write(Rate);
        writer.Write(Rate * 2); writer.Write((short)2); writer.Write((short)16);
        writer.Write("data"u8); writer.Write(bytes);
        foreach (var sample in mix) writer.Write((short)(Math.Clamp(sample, -1, 1) * short.MaxValue));
        writer.Flush();
        return outputWave.ToArray();
    }

    public void Dispose()
    {
        (sink as IDisposable)?.Dispose();
    }
}

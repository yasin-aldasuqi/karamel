using System.Diagnostics;

namespace Karamel.Api.Tests;

/// <summary>
/// Runs the real compiled server (Karamel.Api.dll) as its own process, the way a host runs it.
/// Used for startup behavior: unlike WebApplicationFactory, which finds "its" app by listening
/// to every app being built in the test process, a separate process cannot pick up another
/// test's app when test classes run in parallel.
/// </summary>
public static class ServerProcess
{
    /// <summary>Runs until it exits, or kills it after <paramref name="timeout"/> (TimedOut = true).</summary>
    public static async Task<(int ExitCode, string Output, bool TimedOut)> RunAsync(
        IReadOnlyDictionary<string, string> environment, TimeSpan timeout, params string[] args)
    {
        var start = new ProcessStartInfo("dotnet") { RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add(typeof(Program).Assembly.Location);
        foreach (var arg in args) start.ArgumentList.Add(arg);
        // Only what the test gives: no settings leak in from the machine running the tests.
        foreach (var key in start.Environment.Keys.Where(k => k.StartsWith("Push__") || k.StartsWith("ConnectionStrings__")
            || k is "DATABASE_URL" or "ASPNETCORE_ENVIRONMENT").ToList())
        {
            start.Environment.Remove(key);
        }
        start.Environment["ASPNETCORE_ENVIRONMENT"] = "Testing";
        // If it does start, listen on a free port on this machine only.
        start.Environment["ASPNETCORE_URLS"] = "http://127.0.0.1:0";
        foreach (var (key, value) in environment) start.Environment[key] = value;

        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        var timedOut = false;
        try
        {
            await process.WaitForExitAsync().WaitAsync(timeout);
        }
        catch (TimeoutException)
        {
            timedOut = true;
            process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync();
        }
        return (process.ExitCode, await stdout + await stderr, timedOut);
    }
}

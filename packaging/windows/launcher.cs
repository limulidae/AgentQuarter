// Agent Quarter Windows launcher ("Agent Quarter.exe").
//
// A tiny native entry point so the Windows package has a real .exe
// to double-click (and so winget's portable-zip format has a nested
// executable to point at). All real work stays in launcher.mjs,
// run by the bundled Node runtime next to this file:
//
//   Agent Quarter.exe          <- this program
//   Agent Quarter.bat          <- same thing, kept as a fallback
//   launcher.mjs               <- port picking, data folder, browser
//   runtime\node.exe           <- bundled official Node runtime
//   app\...                    <- built server + frontend
//
// Compiled in CI with the .NET Framework C# compiler that ships with
// Windows (csc.exe), so the exe needs nothing installed: .NET
// Framework 4.x is part of Windows 10/11. See scripts/package.mjs.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

internal static class Program
{
    private static string Quote(string arg)
    {
        if (arg.Length == 0) return "\"\"";
        if (arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        var backslashes = 0;
        foreach (var c in arg)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') sb.Append('\\', backslashes * 2 + 1);
            else sb.Append('\\', backslashes);
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static int Main(string[] args)
    {
        Console.Title = "Agent Quarter";
        var root = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        var node = Path.Combine(root, "runtime", "node.exe");
        var launcher = Path.Combine(root, "launcher.mjs");
        if (!File.Exists(node) || !File.Exists(launcher))
        {
            Console.Error.WriteLine("Agent Quarter could not start: this download looks incomplete.");
            Console.Error.WriteLine("Please download it again and unzip the whole folder,");
            Console.Error.WriteLine("then double-click \"Agent Quarter.exe\" inside it.");
            PauseIfInteractive();
            return 1;
        }

        var psi = new ProcessStartInfo
        {
            FileName = node,
            WorkingDirectory = root,
            UseShellExecute = false,
        };
        var arguments = new StringBuilder(Quote(launcher));
        foreach (var arg in args) arguments.Append(' ').Append(Quote(arg));
        psi.Arguments = arguments.ToString();

        // Ctrl+C reaches every process in this console, including the
        // Node launcher, which stops the office cleanly. This stub
        // must not die first and orphan it, so swallow the signal
        // here and simply wait for the child to finish.
        Console.CancelKeyPress += (sender, e) => { e.Cancel = true; };

        try
        {
            using (var child = Process.Start(psi))
            {
                child.WaitForExit();
                var code = child.ExitCode;
                if (code != 0)
                {
                    Console.Error.WriteLine();
                    Console.Error.WriteLine("Agent Quarter could not start. The message above may say why.");
                    PauseIfInteractive();
                }
                return code;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("Agent Quarter could not start: " + ex.Message);
            PauseIfInteractive();
            return 1;
        }
    }

    private static void PauseIfInteractive()
    {
        // Double-clicked from Explorer the window would vanish before
        // the error can be read; in a terminal / CI (redirected or
        // AQ_SMOKE) never block waiting for a key.
        if (Environment.GetEnvironmentVariable("AQ_SMOKE") == "1") return;
        if (Console.IsInputRedirected || Console.IsOutputRedirected) return;
        Console.Error.WriteLine("Press Enter to close.");
        Console.ReadLine();
    }
}

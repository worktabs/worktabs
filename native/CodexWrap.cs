// The extension needs an executable on Windows. This launcher gives its pipes to the node
// proxy and puts that process and Codex in a job that ends when the extension kills us.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class CodexWrap
{
    static int Main(string[] args)
    {
        try
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            var config = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(File.ReadAllText(Path.Combine(dir, "codex-launch.json")));
            var command = new StringBuilder();
            ChildProcess.AppendArg(command, Path.Combine(dir, "codex-wrap.js"));
            foreach (string arg in args) ChildProcess.AppendArg(command, arg);
            IntPtr job = ChildProcess.CreateKillOnCloseJob();
            var info = new ProcessStartInfo(config["node"], command.ToString()) {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            info.EnvironmentVariables["WORKTABS_CODEX_PROC_ID"] = Process.GetCurrentProcess().Id.ToString();
            using (Process child = Process.Start(info))
            {
                if (!ChildProcess.AssignProcessToJobObject(job, child.Handle)) { child.Kill(); throw new System.ComponentModel.Win32Exception(); }
                var input = Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream, true);
                var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput(), false);
                var error = Pump(child.StandardError.BaseStream, Console.OpenStandardError(), false);
                child.WaitForExit();
                output.Join(5000);
                error.Join(5000);
                return child.ExitCode;
            }
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }

    static Thread Pump(Stream input, Stream output, bool closeOutput)
    {
        var thread = new Thread(() => {
            try {
                var buffer = new byte[64 * 1024];
                int count;
                while ((count = input.Read(buffer, 0, buffer.Length)) > 0) {
                    output.Write(buffer, 0, count);
                    output.Flush();
                }
            } catch (IOException) { }
            catch (ObjectDisposedException) { }
            finally {
                if (closeOutput) {
                    try { output.Close(); } catch (IOException) { } catch (ObjectDisposedException) { }
                }
            }
        }) { IsBackground = true };
        thread.Start();
        return thread;
    }
}

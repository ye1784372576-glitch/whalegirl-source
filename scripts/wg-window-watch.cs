using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace WhaleGirlWindowWatch
{
    internal static class NativeMethods
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO
        {
            public uint cbSize;
            public uint dwTime;
        }

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        public static uint GetIdleMs()
        {
            var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
            if (!GetLastInputInfo(ref info)) return 0;
            uint nowTick = unchecked((uint)Environment.TickCount);
            return unchecked(nowTick - info.dwTime);
        }

        public static void GetActiveWindow(out int pid, out string title)
        {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero)
            {
                pid = -1;
                title = string.Empty;
                return;
            }
            uint rawPid;
            GetWindowThreadProcessId(hwnd, out rawPid);
            pid = (int)rawPid;
            var sb = new StringBuilder(512);
            int len = GetWindowText(hwnd, sb, sb.Capacity);
            title = len > 0 ? sb.ToString() : string.Empty;
        }
    }

    internal sealed class ProcMeta
    {
        public string ProcessName = string.Empty;
        public string ExeName = string.Empty;
        public string ProductName = string.Empty;
        public string FileDescription = string.Empty;
    }

    internal static class Program
    {
        private static readonly Dictionary<int, ProcMeta> Cache = new Dictionary<int, ProcMeta>();
        private static int _lastPid = -1;

        private static ProcMeta ResolveMeta(int pid)
        {
            if (pid <= 0)
            {
                _lastPid = -1;
                return null;
            }
            ProcMeta cached;
            if (pid == _lastPid && Cache.TryGetValue(pid, out cached)) return cached;

            try
            {
                using (var proc = Process.GetProcessById(pid))
                {
                    string procName = proc.ProcessName ?? string.Empty;
                    if (Cache.TryGetValue(pid, out cached) && string.Equals(cached.ProcessName, procName, StringComparison.OrdinalIgnoreCase))
                    {
                        _lastPid = pid;
                        return cached;
                    }
                    string exeName = procName.ToLowerInvariant() + ".exe";
                    string prod = string.Empty;
                    string desc = string.Empty;

                    try
                    {
                        var mod = proc.MainModule;
                        if (mod != null)
                        {
                            if (!string.IsNullOrEmpty(mod.FileName))
                                exeName = Path.GetFileName(mod.FileName).ToLowerInvariant();
                            var ver = mod.FileVersionInfo;
                            if (ver != null)
                            {
                                prod = ver.ProductName ?? string.Empty;
                                desc = ver.FileDescription ?? string.Empty;
                            }
                        }
                    }
                    catch { /* Protected/elevated process: processName is still usable */ }

                    var meta = new ProcMeta
                    {
                        ProcessName = procName,
                        ExeName = exeName,
                        ProductName = prod,
                        FileDescription = desc
                    };
                    Cache[pid] = meta;
                    _lastPid = pid;
                    if (Cache.Count >= 64) PruneCache(pid);
                    return meta;
                }
            }
            catch
            {
                _lastPid = -1;
                return null;
            }
        }

        private static void PruneCache(int keepPid)
        {
            var dead = new List<int>();
            foreach (var kv in Cache)
            {
                if (kv.Key == keepPid) continue;
                try
                {
                    using (var p = Process.GetProcessById(kv.Key)) { }
                }
                catch
                {
                    dead.Add(kv.Key);
                }
            }
            foreach (var id in dead) Cache.Remove(id);
        }

        private static string JsonStr(string s)
        {
            if (string.IsNullOrEmpty(s)) return "\"\"";
            var sb = new StringBuilder(s.Length + 8);
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static bool ParentAlive(int parentPid)
        {
            if (parentPid <= 0) return true;
            try
            {
                using (var p = Process.GetProcessById(parentPid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }

        private static int IntArg(string[] args, string name, int dflt)
        {
            string prefix = "--" + name + "=";
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i].StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    int v;
                    if (int.TryParse(args[i].Substring(prefix.Length), out v)) return v;
                }
                else if (string.Equals(args[i], "--" + name, StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    int v;
                    if (int.TryParse(args[i + 1], out v)) return v;
                }
            }
            return dflt;
        }

        public static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            int parentPid = IntArg(args, "parent-pid", 0);
            int intervalMs = Math.Max(250, Math.Min(10000, IntArg(args, "interval-ms", 1000)));
            bool once = Array.Exists(args, a => string.Equals(a, "--once", StringComparison.OrdinalIgnoreCase));

            var sw = Stopwatch.StartNew();
            while (true)
            {
                if (!ParentAlive(parentPid)) break;

                long tickStart = sw.ElapsedMilliseconds;
                uint idleMs = NativeMethods.GetIdleMs();
                int pid;
                string title;
                NativeMethods.GetActiveWindow(out pid, out title);
                ProcMeta meta = ResolveMeta(pid);
                long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

                var line = new StringBuilder(256);
                line.Append("{\"ts\":").Append(ts);
                line.Append(",\"pid\":").Append(pid);
                line.Append(",\"idleMs\":").Append(idleMs);
                line.Append(",\"proc\":").Append(JsonStr(meta != null ? meta.ProcessName : string.Empty));
                line.Append(",\"exe\":").Append(JsonStr(meta != null ? meta.ExeName : string.Empty));
                line.Append(",\"prod\":").Append(JsonStr(meta != null ? meta.ProductName : string.Empty));
                line.Append(",\"desc\":").Append(JsonStr(meta != null ? meta.FileDescription : string.Empty));
                line.Append(",\"title\":").Append(JsonStr(title));
                line.Append('}');

                Console.WriteLine(line.ToString());
                if (once) break;

                int elapsed = (int)(sw.ElapsedMilliseconds - tickStart);
                int waitMs = Math.Max(100, intervalMs - elapsed);
                Thread.Sleep(waitMs);
            }
            return 0;
        }
    }
}

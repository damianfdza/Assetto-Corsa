// Showroom Web Local: instalador y desinstalador.
// Se compila con el csc.exe de .NET Framework 4 que trae Windows (C# 5); lo hace installer\build.py.
// Con /define:UNINSTALLER se genera Desinstalar.exe (sin el paquete de archivos).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

#if UNINSTALLER
[assembly: AssemblyTitle("Desinstalar Showroom Web Local")]
#else
[assembly: AssemblyTitle("Instalador de Showroom Web Local")]
#endif
[assembly: AssemblyProduct("Showroom Web Local")]
[assembly: AssemblyCompany("Showroom Web Local")]
[assembly: AssemblyCopyright("Licencia Ms-PL")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]
[assembly: AssemblyInformationalVersion("1.0.0")]

namespace ShowroomWebLocal
{
    static class App
    {
        public const string Name = "Showroom Web Local";
        public const string Version = "1.0.0";
        public const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ShowroomWebLocal";
        public const string FirewallRule = "Showroom Web Local";
        public const string Marker = ".showroom-web-local";
        public const string DefaultPreset = "++1";
        public const int Port = 8765;

        // Lo que el instalador pone en su carpeta; el desinstalador borra solo esto
        public static readonly string[] OwnDirs = { "python", "server", "static", "incluidos", "fuente", "cache" };
        public static readonly string[] OwnFiles = { "config.json", "icon.ico", "LEEME.txt", "LICENSE.txt", "Desinstalar.exe",
            "firewall-permitir.cmd", "firewall-quitar.cmd", "install.log", Marker };

        public static string PythonExe(string dir) { return Path.Combine(dir, "python", "python.exe"); }
        public static string AppScript(string dir) { return Path.Combine(dir, "server", "app.py"); }
        public static string StartMenuLink()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Name + ".lnk");
        }
        public static string DesktopLink()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Name + ".lnk");
        }
        public static string DefaultInstallDir()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Name);
        }
    }

    class Options
    {
        public bool Silent, Firewall, NoDesktop;
        public string InstallDir, AcDir, CmDir, RunDir, Snapshot, Test;

        public static Options Parse(string[] args)
        {
            var o = new Options();
            foreach (string a in args)
            {
                string u = a.ToUpperInvariant();
                if (u == "/S") o.Silent = true;
                else if (u == "/FIREWALL") o.Firewall = true;
                else if (u == "/NODESKTOP") o.NoDesktop = true;
                else if (u.StartsWith("/D=")) o.InstallDir = a.Substring(3).Trim('"');
                else if (u.StartsWith("/AC=")) o.AcDir = a.Substring(4).Trim('"');
                else if (u.StartsWith("/CM=")) o.CmDir = a.Substring(4).Trim('"');
                else if (u.StartsWith("/RUN=")) o.RunDir = a.Substring(5).Trim('"');
                else if (u.StartsWith("/SNAPSHOT=")) o.Snapshot = a.Substring(10).Trim('"');
                else if (u.StartsWith("/PRUEBA=")) o.Test = a.Substring(8).Trim('"');
            }
            return o;
        }
    }

    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Options o = Options.Parse(args);
#if UNINSTALLER
            return Uninstaller.Run(o);
#else
            if (o.Silent) return SilentInstall(o);
            var form = new WizardForm(o);
            if (o.Snapshot != null) return form.SaveSnapshots(o.Snapshot);
            if (o.Test != null) return o.InstallDir == null ? 2 : form.RunTest(o.Test);
            Application.Run(form);
            return 0;
#endif
        }

#if !UNINSTALLER
        // Instalación sin ventanas: /S [/D=carpeta] [/AC=carpeta] [/CM=carpeta] [/NODESKTOP] [/FIREWALL]
        static int SilentInstall(Options o)
        {
            var job = new InstallJob();
            try
            {
                string ac = o.AcDir ?? Detect.FindAc() ?? "";
                job.AcRoot = Detect.NormalizeAc(ac) ?? ac;
                job.PresetsDir = Detect.PresetsDir(o.CmDir ?? Detect.CmDataDefault());
                string dir = Detect.CleanPath(o.InstallDir ?? App.DefaultInstallDir());
                string err = Detect.CheckInstallDir(ref dir, job.AcRoot);
                if (err != null) throw new InvalidOperationException(err);
                job.InstallDir = dir;
                job.Desktop = !o.NoDesktop;
                job.Firewall = o.Firewall;
                job.Run();
                return 0;
            }
            catch (Exception e)
            {
                try
                {
                    File.WriteAllText(Path.Combine(Path.GetTempPath(), "ShowroomWebLocal-instalacion.log"),
                        job.LogText + "\r\nERROR: " + e, new UTF8Encoding(false));
                }
                catch (Exception) { }
                return 1;
            }
        }
#endif
    }

    static class Detect
    {
        public static string CleanPath(string path)
        {
            string p = Path.GetFullPath(Environment.ExpandEnvironmentVariables(path.Trim().Trim('"')));
            string root = Path.GetPathRoot(p) ?? "";
            if (p.Length > root.Length) p = p.TrimEnd('\\', '/');
            return p;
        }

        public static bool IsInside(string child, string parent)
        {
            try
            {
                string c = CleanPath(child).TrimEnd('\\') + "\\";
                string p = CleanPath(parent).TrimEnd('\\') + "\\";
                return c.StartsWith(p, StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception) { return false; }
        }

        // Carpeta raíz de Assetto Corsa; acepta también content o content\cars
        public static string NormalizeAc(string path)
        {
            if (string.IsNullOrWhiteSpace(path)) return null;
            try
            {
                string p = CleanPath(path);
                if (Directory.Exists(Path.Combine(p, "content", "cars"))) return p;
                DirectoryInfo d = new DirectoryInfo(p);
                if (d.Name.Equals("cars", StringComparison.OrdinalIgnoreCase) && d.Parent != null
                    && d.Parent.Name.Equals("content", StringComparison.OrdinalIgnoreCase) && d.Parent.Parent != null)
                    return d.Parent.Parent.FullName;
                if (d.Name.Equals("content", StringComparison.OrdinalIgnoreCase) && d.Parent != null
                    && Directory.Exists(Path.Combine(p, "cars")))
                    return d.Parent.FullName;
            }
            catch (Exception) { }
            return null;
        }

        public static string FindAc()
        {
            var libs = new List<string>();
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam"))
                {
                    string steam = k == null ? null : k.GetValue("SteamPath") as string;
                    if (!string.IsNullOrEmpty(steam))
                    {
                        steam = steam.Replace('/', '\\');
                        libs.Add(steam);
                        string vdf = Path.Combine(steam, "steamapps", "libraryfolders.vdf");
                        if (File.Exists(vdf))
                            foreach (Match m in Regex.Matches(File.ReadAllText(vdf), "\"path\"\\s+\"([^\"]+)\""))
                                libs.Add(m.Groups[1].Value.Replace("\\\\", "\\"));
                    }
                }
            }
            catch (Exception) { }
            try
            {
                foreach (DriveInfo d in DriveInfo.GetDrives())
                {
                    if (d.DriveType != DriveType.Fixed) continue;
                    string r = d.Name;
                    libs.Add(Path.Combine(r, "SteamLibrary"));
                    libs.Add(Path.Combine(r, "Steam"));
                    libs.Add(Path.Combine(r, "Program Files (x86)", "Steam"));
                    libs.Add(Path.Combine(r, "Program Files", "Steam"));
                    libs.Add(Path.Combine(r, "Games", "Steam"));
                    libs.Add(Path.Combine(r, "Games", "SteamLibrary"));
                }
            }
            catch (Exception) { }
            foreach (string lib in libs)
            {
                string ac = NormalizeAc(Path.Combine(lib, "steamapps", "common", "assettocorsa"));
                if (ac != null) return ac;
            }
            return null;
        }

        public static string CmDataDefault()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AcTools Content Manager");
        }

        // Carpeta de presets de Custom Showroom a partir de lo que eligió el usuario
        public static string PresetsDir(string cm)
        {
            if (string.IsNullOrWhiteSpace(cm)) return null;
            try
            {
                string p = CleanPath(cm);
                string[] tries = { Path.Combine(p, "Presets", "Custom Showroom"), Path.Combine(p, "Custom Showroom"), p };
                foreach (string t in tries)
                    if (CountPresets(t) > 0) return t;
                // Carpeta del programa (Content Manager.exe): los datos están en %LOCALAPPDATA%
                if (Directory.Exists(p) && Directory.GetFiles(p, "*.exe").Any(f => Path.GetFileName(f).StartsWith("Content Manager", StringComparison.OrdinalIgnoreCase)))
                {
                    string d = Path.Combine(CmDataDefault(), "Presets", "Custom Showroom");
                    if (CountPresets(d) > 0) return d;
                }
            }
            catch (Exception) { }
            return null;
        }

        public static int CountPresets(string dir)
        {
            try { return Directory.Exists(dir) ? Directory.GetFiles(dir, "*.cmpreset").Length : 0; }
            catch (Exception) { return 0; }
        }

        public static int CountCars(string acRoot)
        {
            try { return Directory.GetDirectories(Path.Combine(acRoot, "content", "cars")).Length; }
            catch (Exception) { return 0; }
        }

        // Devuelve un mensaje de error o null; si la carpeta ya tiene otros archivos usa una subcarpeta
        public static string CheckInstallDir(ref string dir, string acRoot)
        {
            if (string.IsNullOrWhiteSpace(dir)) return "Escriba la carpeta de instalación.";
            string p;
            try { p = CleanPath(dir); }
            catch (Exception) { return "La carpeta de instalación no es válida."; }
            if (!Path.IsPathRooted(p) || p.StartsWith("\\\\")) return "Elija una carpeta de un disco de este equipo.";
            if (p.Length <= 3) return "Elija una carpeta, no la raíz de una unidad.";
            if (!string.IsNullOrEmpty(acRoot) && (IsInside(p, acRoot) || IsInside(acRoot, p)))
                return "No instale dentro de la carpeta de Assetto Corsa.";
            if (IsInside(p, Environment.GetFolderPath(Environment.SpecialFolder.Windows)))
                return "Elija una carpeta fuera de Windows.";
            try
            {
                if (HasOtherFiles(p))
                {
                    p = Path.Combine(p, App.Name);
                    if (HasOtherFiles(p)) return "La carpeta elegida ya contiene otros archivos. Elija una carpeta vacía.";
                }
                Directory.CreateDirectory(p);
                string test = Path.Combine(p, ".prueba-escritura");
                File.WriteAllText(test, "ok");
                File.Delete(test);
            }
            catch (Exception)
            {
                return "No hay permiso para escribir en esa carpeta. Elija otra; la sugerida no necesita permisos de administrador.";
            }
            dir = p;
            return null;
        }

        // Carpeta con archivos que no son de una instalación anterior de este programa
        public static bool HasOtherFiles(string p)
        {
            return Directory.Exists(p) && !File.Exists(Path.Combine(p, App.Marker)) && Directory.EnumerateFileSystemEntries(p).Any();
        }

        public static List<string> LanAddresses()
        {
            var list = new List<string>();
            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    string desc = (ni.Description + " " + ni.Name).ToLowerInvariant();
                    if (desc.Contains("virtual") || desc.Contains("vethernet") || desc.Contains("hyper-v") || desc.Contains("vmware")) continue;
                    foreach (UnicastIPAddressInformation ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string ip = ua.Address.ToString();
                        if (ip.StartsWith("169.254.") || ip.StartsWith("127.")) continue;
                        if (!list.Contains(ip)) list.Add(ip);
                    }
                }
            }
            catch (Exception) { }
            return list;
        }
    }

    static class Ops
    {
        public static void StopRunning(string dir)
        {
            string exe = Path.GetFullPath(App.PythonExe(dir));
            foreach (string name in new[] { "python", "pythonw" })
                foreach (Process p in Process.GetProcessesByName(name))
                {
                    try
                    {
                        if (string.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(5000);
                        }
                    }
                    catch (Exception) { }
                    finally { p.Dispose(); }
                }
        }

        public static void DeleteDir(string path)
        {
            for (int i = 0; i < 12 && Directory.Exists(path); i++)
            {
                try { Directory.Delete(path, true); }
                catch (Exception) { Thread.Sleep(500); }
            }
            if (Directory.Exists(path))
                throw new IOException("No se pudo borrar " + path + ". Cierre el showroom y vuelva a intentar.");
        }

        public static long DirSize(string dir)
        {
            long n = 0;
            try
            {
                foreach (string f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                    try { n += new FileInfo(f).Length; }
                    catch (Exception) { }
            }
            catch (Exception) { }
            return n;
        }

        public static void CreateShortcut(string lnk, string dir)
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            try
            {
                object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
                Type st = sc.GetType();
                st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { App.PythonExe(dir) });
                st.InvokeMember("Arguments", BindingFlags.SetProperty, null, sc, new object[] { "\"" + App.AppScript(dir) + "\" --open" });
                st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { dir });
                st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { Path.Combine(dir, "icon.ico") + ",0" });
                st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "Autos de Assetto Corsa en el navegador" });
                st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
                Marshal.ReleaseComObject(sc);
            }
            finally { Marshal.ReleaseComObject(shell); }
        }

        public static string ShortcutTarget(string lnk)
        {
            if (!File.Exists(lnk)) return null;
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            try
            {
                object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
                string target = sc.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, sc, null) as string;
                Marshal.ReleaseComObject(sc);
                return target;
            }
            catch (Exception) { return null; }
            finally { Marshal.ReleaseComObject(shell); }
        }

        public static void WriteFirewallScripts(string dir)
        {
            string head = "@echo off\r\nchcp 65001 >nul\r\n";
            string rule = "name=\"" + App.FirewallRule + "\"";
            string add = head
                + "netsh advfirewall firewall delete rule " + rule + " >nul 2>&1\r\n"
                + "netsh advfirewall firewall add rule " + rule + " dir=in action=allow program=\"" + App.PythonExe(dir)
                + "\" enable=yes profile=private,public protocol=TCP remoteip=localsubnet\r\n";
            string del = head + "netsh advfirewall firewall delete rule " + rule + "\r\n";
            File.WriteAllText(Path.Combine(dir, "firewall-permitir.cmd"), add, new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(dir, "firewall-quitar.cmd"), del, new UTF8Encoding(false));
        }

        // Ejecuta un .cmd como administrador (Windows pide confirmación). false si se canceló.
        public static bool RunElevated(string cmdFile)
        {
            try
            {
                var psi = new ProcessStartInfo(cmdFile);
                psi.Verb = "runas";
                psi.UseShellExecute = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return false;
                    p.WaitForExit(120000);
                    return p.HasExited && p.ExitCode == 0;
                }
            }
            catch (Exception) { return false; }
        }

        public static bool FirewallRuleExists()
        {
            try
            {
                var psi = new ProcessStartInfo("netsh.exe", "advfirewall firewall show rule name=\"" + App.FirewallRule + "\"");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process p = Process.Start(psi))
                {
                    p.StandardOutput.ReadToEnd();
                    p.WaitForExit(20000);
                    return p.HasExited && p.ExitCode == 0;
                }
            }
            catch (Exception) { return false; }
        }

        public static void Launch(string dir)
        {
            var psi = new ProcessStartInfo(App.PythonExe(dir), "\"" + App.AppScript(dir) + "\" --open");
            psi.WorkingDirectory = dir;
            psi.UseShellExecute = true;
            Process.Start(psi);
        }
    }

#if !UNINSTALLER
    class InstallJob
    {
        public string InstallDir, AcRoot, PresetsDir;
        public bool Desktop = true, Firewall;
        public bool FirewallOk;
        public int Port = App.Port;
        public Action<int, string> Progress = delegate { };
        readonly StringBuilder log = new StringBuilder();

        public string LogText { get { return log.ToString(); } }

        void Log(string s) { log.AppendLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + s); }

        public static Stream OpenPayload()
        {
            return Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip");
        }

        // Tamaño sin comprimir y cantidad de presets incluidos
        public static void PayloadInfo(out long bytes, out int presets)
        {
            bytes = 0;
            presets = 0;
            using (Stream s = OpenPayload())
            {
                if (s == null) return;
                using (var z = new ZipArchive(s, ZipArchiveMode.Read))
                    foreach (ZipArchiveEntry e in z.Entries)
                    {
                        bytes += e.Length;
                        if (e.FullName.StartsWith("incluidos/presets/", StringComparison.OrdinalIgnoreCase)
                            && e.FullName.EndsWith(".cmpreset", StringComparison.OrdinalIgnoreCase)) presets++;
                    }
            }
        }

        public void Run()
        {
            string dir = InstallDir;
            Log("Showroom Web Local " + App.Version);
            Log("Carpeta: " + dir);
            Log("Assetto Corsa: " + AcRoot);
            Log("Presets de CM: " + (PresetsDir ?? "(ninguno; se usan los incluidos)"));
            Directory.CreateDirectory(dir);
            // La marca va primero: si la instalación se interrumpe, reintentar o desinstalar reconoce la carpeta
            File.WriteAllText(Path.Combine(dir, App.Marker), App.Version, new UTF8Encoding(false));
            Progress(0, "Cerrando el showroom si está abierto…");
            Ops.StopRunning(dir);
            Progress(1, "Quitando la versión anterior…");
            foreach (string d in new[] { "python", "server", "static", "incluidos", "fuente" })
                Ops.DeleteDir(Path.Combine(dir, d));
            Extract(dir);
            Progress(96, "Guardando la configuración…");
            WriteConfig(dir);
            Progress(97, "Creando accesos directos…");
            Ops.CreateShortcut(App.StartMenuLink(), dir);
            if (Desktop) Ops.CreateShortcut(App.DesktopLink(), dir);
            Ops.WriteFirewallScripts(dir);
            if (Firewall)
            {
                Progress(98, "Permiso del firewall: confirme en la ventana de Windows…");
                Ops.RunElevated(Path.Combine(dir, "firewall-permitir.cmd"));
            }
            FirewallOk = Ops.FirewallRuleExists();
            Log("Regla del firewall: " + (FirewallOk ? "sí" : "no"));
            Progress(99, "Registrando el programa en Windows…");
            Register(dir);
            Log("Instalación terminada");
            File.WriteAllText(Path.Combine(dir, "install.log"), log.ToString(), new UTF8Encoding(false));
            Progress(100, "Instalación terminada.");
        }

        void Extract(string dir)
        {
            string root = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
            using (Stream s = OpenPayload())
            {
                if (s == null) throw new InvalidOperationException("El instalador está incompleto: falta el paquete de archivos.");
                using (var zip = new ZipArchive(s, ZipArchiveMode.Read))
                {
                    long total = Math.Max(1, zip.Entries.Sum(e => e.Length));
                    long done = 0;
                    int lastPct = -1;
                    var buf = new byte[1 << 20];
                    foreach (ZipArchiveEntry e in zip.Entries)
                    {
                        string dest = Path.GetFullPath(Path.Combine(root, e.FullName.Replace('/', '\\')));
                        if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;
                        if (e.FullName.EndsWith("/")) { Directory.CreateDirectory(dest); continue; }
                        Directory.CreateDirectory(Path.GetDirectoryName(dest));
                        using (Stream src = e.Open())
                        using (var dst = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16))
                        {
                            int n;
                            while ((n = src.Read(buf, 0, buf.Length)) > 0)
                            {
                                dst.Write(buf, 0, n);
                                done += n;
                                int pct = 2 + (int)(93 * done / total);
                                if (pct != lastPct)
                                {
                                    lastPct = pct;
                                    Progress(pct, "Copiando archivos… " + e.FullName);
                                }
                            }
                        }
                        try { File.SetLastWriteTime(dest, e.LastWriteTime.DateTime); }
                        catch (Exception) { }
                    }
                    Log("Archivos copiados: " + zip.Entries.Count + " (" + (total / 1048576) + " MB)");
                }
            }
        }

        void WriteConfig(string dir)
        {
            string path = Path.Combine(dir, "config.json");
            int port = Port;
            try
            {
                // Conserva el puerto si el usuario lo había cambiado
                if (File.Exists(path))
                {
                    Match m = Regex.Match(File.ReadAllText(path), "\"port\"\\s*:\\s*(\\d+)");
                    if (m.Success) port = int.Parse(m.Groups[1].Value);
                }
            }
            catch (Exception) { }
            Port = port;
            var sb = new StringBuilder();
            sb.Append("{\n");
            sb.Append("  \"ac_root\": ").Append(Json(AcRoot ?? "")).Append(",\n");
            sb.Append("  \"presets_dir\": ").Append(Json(PresetsDir ?? "")).Append(",\n");
            sb.Append("  \"default_preset\": ").Append(Json(App.DefaultPreset)).Append(",\n");
            sb.Append("  \"port\": ").Append(port).Append("\n");
            sb.Append("}\n");
            File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
        }

        static string Json(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        void Register(string dir)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(App.UninstallKey))
            {
                string un = Path.Combine(dir, "Desinstalar.exe");
                k.SetValue("DisplayName", App.Name);
                k.SetValue("DisplayVersion", App.Version);
                k.SetValue("Publisher", App.Name);
                k.SetValue("DisplayIcon", Path.Combine(dir, "icon.ico"));
                k.SetValue("InstallLocation", dir);
                k.SetValue("UninstallString", "\"" + un + "\"");
                k.SetValue("QuietUninstallString", "\"" + un + "\" /S");
                k.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"));
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                k.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, Ops.DirSize(dir) / 1024), RegistryValueKind.DWord);
                k.SetValue("Firewall", FirewallOk ? 1 : 0, RegistryValueKind.DWord);
            }
        }
    }

    // Diálogo moderno de Windows para elegir carpetas (el FolderBrowserDialog de .NET 4 es el árbol antiguo)
    static class FolderPicker
    {
        [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
        class FileOpenDialog { }

        [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileDialog
        {
            [PreserveSig] int Show(IntPtr parent);
            void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
            void SetFileTypeIndex(uint iFileType);
            void GetFileTypeIndex(out uint piFileType);
            void Advise(IntPtr pfde, out uint pdwCookie);
            void Unadvise(uint dwCookie);
            void SetOptions(uint fos);
            void GetOptions(out uint pfos);
            void SetDefaultFolder(IShellItem psi);
            void SetFolder(IShellItem psi);
            void GetFolder(out IShellItem ppsi);
            void GetCurrentSelection(out IShellItem ppsi);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
            void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
            void GetResult(out IShellItem ppsi);
            void AddPlace(IShellItem psi, int fdap);
            void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
            void Close(int hr);
            void SetClientGuid(ref Guid guid);
            void ClearClientData();
            void SetFilter(IntPtr pFilter);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem
        {
            void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
            void GetParent(out IShellItem ppsi);
            void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
            void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
            void Compare(IShellItem psi, uint hint, out int piOrder);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem ppv);

        const uint FOS_NOCHANGEDIR = 0x8, FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
        const uint SIGDN_FILESYSPATH = 0x80058000;
        const int HR_CANCELLED = unchecked((int)0x800704C7);

        // Carpeta elegida, o null si se canceló. Lanza una excepción si el diálogo no está disponible.
        public static string Pick(IWin32Window owner, string title, string initial)
        {
            var dlg = (IFileDialog)new FileOpenDialog();
            try
            {
                uint opts;
                dlg.GetOptions(out opts);
                dlg.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR);
                dlg.SetTitle(title);
                if (!string.IsNullOrEmpty(initial))
                {
                    try
                    {
                        IShellItem folder;
                        SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID, out folder);
                        dlg.SetFolder(folder);
                        Marshal.ReleaseComObject(folder);
                    }
                    catch (Exception) { }
                }
                int hr = dlg.Show(owner == null ? IntPtr.Zero : owner.Handle);
                if (hr == HR_CANCELLED) return null;
                if (hr != 0) Marshal.ThrowExceptionForHR(hr);
                IShellItem item;
                dlg.GetResult(out item);
                string path;
                item.GetDisplayName(SIGDN_FILESYSPATH, out path);
                Marshal.ReleaseComObject(item);
                return path;
            }
            finally { Marshal.ReleaseComObject(dlg); }
        }
    }

    class WizardForm : Form
    {
        readonly Options opt;
        readonly Label title = new Label(), subtitle = new Label();
        readonly Panel[] pages = new Panel[6];
        readonly Button back = new Button(), next = new Button(), cancel = new Button();
        int page;

        readonly TextBox acBox = new TextBox(), cmBox = new TextBox(), dirBox = new TextBox();
        readonly Label acStatus = new Label(), cmStatus = new Label(), spaceLabel = new Label();
        readonly CheckBox desktopCheck = new CheckBox(), firewallCheck = new CheckBox(), runCheck = new CheckBox();
        readonly ProgressBar bar = new ProgressBar();
        readonly Label progressLabel = new Label(), doneLabel = new Label();

        long payloadBytes = -1;
        int bundledPresets;
        bool busy, finished, testMode;
        Exception testError;
        InstallJob job;

        static readonly string[] Titles = {
            "Bienvenido a Showroom Web Local", "Ubicación de Assetto Corsa", "Ubicación de Content Manager",
            "Carpeta de instalación", "Instalando", "Instalación terminada" };
        static readonly string[] Subtitles = {
            "Versión " + App.Version,
            "Carpeta del juego; de ahí se leen los autos (content\\cars).",
            "De ahí se leen los presets de Custom Showroom.",
            "Dónde se instalará Showroom Web Local.",
            "Espere mientras se copian los archivos.",
            "Showroom Web Local está listo." };

        public WizardForm(Options o)
        {
            opt = o;
            // Diseño a 96 ppp; ResumeLayout lo escala según la configuración de pantalla
            SuspendLayout();
            AutoScaleDimensions = new SizeF(7f, 15f);
            AutoScaleMode = AutoScaleMode.Font;
            Font = new Font("Segoe UI", 9f);
            Text = "Instalar " + App.Name;
            ClientSize = new Size(620, 440);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch (Exception) { }

            var header = new Panel { BackColor = Color.White, Location = new Point(0, 0), Size = new Size(620, 66) };
            title.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            title.AutoSize = true;
            title.Location = new Point(18, 10);
            subtitle.AutoSize = true;
            subtitle.Location = new Point(20, 38);
            subtitle.ForeColor = Color.FromArgb(70, 70, 70);
            header.Controls.Add(title);
            header.Controls.Add(subtitle);
            Controls.Add(header);
            Controls.Add(new Label { BorderStyle = BorderStyle.Fixed3D, Location = new Point(0, 66), Size = new Size(620, 2) });
            Controls.Add(new Label { BorderStyle = BorderStyle.Fixed3D, Location = new Point(0, 388), Size = new Size(620, 2) });

            back.Text = "< Atrás";
            next.Text = "Siguiente >";
            cancel.Text = "Cancelar";
            back.SetBounds(330, 400, 88, 28);
            next.SetBounds(422, 400, 88, 28);
            cancel.SetBounds(520, 400, 88, 28);
            back.Click += delegate { if (page > 0 && page < 4) ShowPage(page - 1); };
            next.Click += delegate { Next(); };
            cancel.Click += delegate { Close(); };
            Controls.Add(back);
            Controls.Add(next);
            Controls.Add(cancel);
            AcceptButton = next;

            for (int i = 0; i < pages.Length; i++)
            {
                pages[i] = new Panel { Location = new Point(26, 82), Size = new Size(570, 296), Visible = false };
                Controls.Add(pages[i]);
            }
            BuildWelcome(pages[0]);
            BuildFolderPage(pages[1], "Carpeta de Assetto Corsa:", acBox, acStatus, false,
                "Puede elegir la carpeta del juego (por ejemplo ...\\steamapps\\common\\assettocorsa) o directamente content\\cars.");
            BuildFolderPage(pages[2], "Carpeta de datos de Content Manager:", cmBox, cmStatus, false,
                "Normalmente es %LOCALAPPDATA%\\AcTools Content Manager (los presets están en Presets\\Custom Showroom). "
                + "También puede elegir la carpeta donde está Content Manager.exe.\n\n"
                + "Si ahí no hay presets (por ejemplo, después de formatear), se usan los incluidos en este instalador, con ++1 por defecto.");
            BuildInstallPage(pages[3]);
            BuildProgressPage(pages[4]);
            BuildDonePage(pages[5]);

            acBox.Text = o.AcDir ?? Detect.FindAc() ?? "";
            cmBox.Text = o.CmDir ?? Detect.CmDataDefault();
            dirBox.Text = o.InstallDir ?? App.DefaultInstallDir();
            acBox.TextChanged += delegate { UpdateAcStatus(); };
            cmBox.TextChanged += delegate { UpdateCmStatus(); };
            dirBox.TextChanged += delegate { UpdateSpace(); };
            FormClosing += OnClosing;
            ResumeLayout(false);
            PerformLayout();
            ShowPage(0);
        }

        // Párrafo de ancho fijo; Stack ajusta su altura al texto
        static Label Para(string text, int gapAfter)
        {
            return new Label { Text = text, Width = 566, Margin = new Padding(0, 0, 0, gapAfter) };
        }

        // Ajusta la altura de los textos y apila los controles de la página en el orden en que se agregaron.
        // Se llama al mostrar la página, cuando el formulario ya está escalado a los ppp de la pantalla.
        static void Stack(Control page)
        {
            if (page == null) return;
            int y = 0;
            foreach (Control c in page.Controls)
            {
                if (c is Label) c.Height = c.GetPreferredSize(new Size(c.Width, 0)).Height;
                c.Top = y;
                y = c.Bottom + c.Margin.Bottom;
            }
        }

        void BuildWelcome(Panel p)
        {
            p.Controls.Add(Para("Este asistente instala Showroom Web Local: los autos de Assetto Corsa en el navegador, "
                + "con el aspecto del Custom Showroom de Content Manager (preset ++1).", 10));
            p.Controls.Add(Para("Se ve en esta PC y en el celular u otros equipos conectados a la misma red Wi-Fi.", 10));
            p.Controls.Add(Para("Incluye todo lo necesario: Python 3.12 con numpy y Pillow, el servidor, la página web, "
                + "sus presets de Custom Showroom y el showroom del preset ++1. "
                + "No necesita Internet ni permisos de administrador.", 10));
            p.Controls.Add(Para("Pasos: 1) carpeta de Assetto Corsa, 2) carpeta de Content Manager, "
                + "3) carpeta de instalación y 4) instalar.", 10));
            p.Controls.Add(Para("Haga clic en Siguiente para continuar.", 0));
        }

        void BuildFolderPage(Panel p, string label, TextBox box, Label status, bool newFolder, string note)
        {
            p.Controls.Add(Para(label, 4));
            var row = new Panel { Width = 566, Height = 28, Margin = new Padding(0, 0, 0, 6) };
            box.SetBounds(0, 2, 470, 24);
            var browse = new Button { Text = "Examinar..." };
            browse.SetBounds(478, 0, 88, 27);
            browse.Click += delegate { Browse(box, label.TrimEnd(':'), newFolder); };
            row.Controls.Add(box);
            row.Controls.Add(browse);
            p.Controls.Add(row);
            status.Width = 566;
            status.Margin = new Padding(0, 0, 0, 12);
            p.Controls.Add(status);
            var n = Para(note, 12);
            n.ForeColor = Color.FromArgb(80, 80, 80);
            p.Controls.Add(n);
        }

        void BuildInstallPage(Panel p)
        {
            BuildFolderPage(p, "Instalar en:", dirBox, spaceLabel, true,
                "La carpeta sugerida es solo para su usuario y no necesita permisos de administrador.");
            desktopCheck.Text = "Crear acceso directo en el escritorio";
            desktopCheck.Checked = !opt.NoDesktop;
            desktopCheck.SetBounds(0, 0, 566, 24);
            desktopCheck.Margin = new Padding(0, 0, 0, 4);
            firewallCheck.Text = "Permitir el acceso desde celulares y otros equipos de la red";
            firewallCheck.Checked = true;
            firewallCheck.SetBounds(0, 0, 566, 24);
            firewallCheck.Margin = new Padding(0);
            var fwNote = Para("Windows pedirá permiso de administrador para agregar la regla del firewall.", 0);
            fwNote.Left = 18;
            fwNote.Width = 548;
            fwNote.ForeColor = Color.FromArgb(80, 80, 80);
            p.Controls.Add(desktopCheck);
            p.Controls.Add(firewallCheck);
            p.Controls.Add(fwNote);
        }

        void BuildProgressPage(Panel p)
        {
            p.Controls.Add(Para("Progreso:", 4));
            bar.SetBounds(0, 0, 566, 24);
            bar.Margin = new Padding(0, 0, 0, 10);
            bar.Minimum = 0;
            bar.Maximum = 100;
            p.Controls.Add(bar);
            progressLabel.Width = 566;
            progressLabel.AutoEllipsis = true;
            p.Controls.Add(progressLabel);
        }

        void BuildDonePage(Panel p)
        {
            doneLabel.Width = 566;
            doneLabel.Margin = new Padding(0, 0, 0, 12);
            runCheck.Text = "Abrir Showroom Web Local ahora";
            runCheck.Checked = true;
            runCheck.SetBounds(0, 0, 566, 24);
            p.Controls.Add(doneLabel);
            p.Controls.Add(runCheck);
        }

        void Browse(TextBox box, string description, bool newFolder)
        {
            string cur = null;
            try
            {
                cur = Detect.CleanPath(box.Text);
                while (!string.IsNullOrEmpty(cur) && !Directory.Exists(cur)) cur = Path.GetDirectoryName(cur);
            }
            catch (Exception) { cur = null; }
            string sel;
            try { sel = FolderPicker.Pick(this, description, cur); }
            catch (Exception)
            {
                // Diálogo clásico si el moderno no está disponible
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = description;
                    dlg.ShowNewFolderButton = newFolder;
                    if (!string.IsNullOrEmpty(cur)) dlg.SelectedPath = cur;
                    sel = dlg.ShowDialog(this) == DialogResult.OK ? dlg.SelectedPath : null;
                }
            }
            if (string.IsNullOrEmpty(sel)) return;
            // Para instalar en una carpeta con otros archivos se usa una subcarpeta propia
            if (box == dirBox && Detect.HasOtherFiles(sel)) sel = Path.Combine(sel, App.Name);
            box.Text = sel;
        }

        void SetStatus(Label l, bool ok, string text)
        {
            l.ForeColor = ok ? Color.FromArgb(20, 120, 40) : Color.FromArgb(180, 40, 30);
            l.Text = (ok ? "✓ " : "✗ ") + text;
        }

        void UpdateAcStatus()
        {
            string ac = Detect.NormalizeAc(acBox.Text);
            if (ac == null) SetStatus(acStatus, false, "No se encontró content\\cars en esa carpeta.");
            else SetStatus(acStatus, true, "Assetto Corsa encontrado: " + Detect.CountCars(ac) + " autos.\n" + ac);
            Stack(acStatus.Parent);
        }

        void UpdateCmStatus()
        {
            string pd = Detect.PresetsDir(cmBox.Text);
            if (pd != null) SetStatus(cmStatus, true, Detect.CountPresets(pd) + " presets de Custom Showroom.\n" + pd);
            else
            {
                cmStatus.ForeColor = Color.FromArgb(150, 100, 0);
                cmStatus.Text = "Ahí no hay presets de Custom Showroom; se usarán los " + bundledPresets + " incluidos.";
            }
            Stack(cmStatus.Parent);
        }

        void UpdateSpace()
        {
            try
            {
                string root = Path.GetPathRoot(Detect.CleanPath(dirBox.Text));
                long free = new DriveInfo(root).AvailableFreeSpace;
                spaceLabel.ForeColor = SystemColors.ControlText;
                spaceLabel.Text = "Espacio necesario: " + (payloadBytes / 1048576 + 1) + " MB (más la caché, que crece al abrir autos).\n"
                    + "Espacio disponible en " + root + ": " + (free / 1048576) + " MB.";
            }
            catch (Exception) { spaceLabel.Text = ""; }
            Stack(spaceLabel.Parent);
        }

        void ShowPage(int i)
        {
            if (i >= 1 && payloadBytes < 0)
            {
                try { InstallJob.PayloadInfo(out payloadBytes, out bundledPresets); }
                catch (Exception) { payloadBytes = 0; }
            }
            page = i;
            for (int k = 0; k < pages.Length; k++) pages[k].Visible = k == i;
            title.Text = Titles[i];
            subtitle.Text = Subtitles[i];
            back.Visible = i > 0 && i < 4;
            back.Enabled = i > 0 && i < 4;
            cancel.Visible = i < 5;
            cancel.Enabled = i < 4;
            next.Enabled = i != 4;
            next.Text = i == 3 ? "Instalar" : i == 5 ? "Finalizar" : "Siguiente >";
            if (i == 1) UpdateAcStatus();
            if (i == 2) UpdateCmStatus();
            if (i == 3) UpdateSpace();
            Stack(pages[i]);
        }

        void Next()
        {
            if (page == 0) { ShowPage(1); return; }
            if (page == 1)
            {
                if (Detect.NormalizeAc(acBox.Text) == null)
                {
                    if (testMode) throw new InvalidOperationException("No se encontró Assetto Corsa.");
                    var r = MessageBox.Show(this, "No encontré la carpeta content\\cars ahí.\n\n"
                        + "¿Continuar de todos modos? Podrá corregirlo después en config.json.",
                        App.Name, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                    if (r != DialogResult.Yes) return;
                }
                ShowPage(2);
                return;
            }
            if (page == 2) { ShowPage(3); return; }
            if (page == 3) { StartInstall(); return; }
            if (page == 5)
            {
                if (runCheck.Checked && job != null)
                {
                    try { Ops.Launch(job.InstallDir); }
                    catch (Exception e) { MessageBox.Show(this, "No se pudo abrir: " + e.Message, App.Name); }
                }
                finished = true;
                Close();
            }
        }

        void StartInstall()
        {
            string acText = acBox.Text.Trim();
            string ac = Detect.NormalizeAc(acText) ?? acText;
            string dir = dirBox.Text;
            string err = Detect.CheckInstallDir(ref dir, ac);
            if (err != null)
            {
                if (testMode) throw new InvalidOperationException(err);
                MessageBox.Show(this, err, App.Name, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            dirBox.Text = dir;
            job = new InstallJob
            {
                InstallDir = dir,
                AcRoot = ac,
                PresetsDir = Detect.PresetsDir(cmBox.Text),
                Desktop = desktopCheck.Checked,
                Firewall = firewallCheck.Checked,
            };
            job.Progress = (pct, text) => BeginInvoke((Action)(() =>
            {
                bar.Value = Math.Max(0, Math.Min(100, pct));
                progressLabel.Text = text;
            }));
            busy = true;
            ShowPage(4);
            var t = new Thread(() =>
            {
                Exception error = null;
                try { job.Run(); }
                catch (Exception e) { error = e; }
                BeginInvoke((Action)(() => InstallDone(error)));
            });
            t.IsBackground = true;
            t.Start();
        }

        void InstallDone(Exception error)
        {
            busy = false;
            if (error != null)
            {
                if (testMode)
                {
                    testError = error;
                    ShowPage(3);
                    return;
                }
                MessageBox.Show(this, "La instalación no se completó:\n\n" + error.Message, App.Name,
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                ShowPage(3);
                return;
            }
            var sb = new StringBuilder();
            sb.Append("Showroom Web Local quedó instalado en:\n").Append(job.InstallDir).Append("\n\n");
            sb.Append("Para abrirlo, use el acceso directo «Showroom Web Local» del menú Inicio");
            sb.Append(job.Desktop ? " o del escritorio" : "").Append(". Se abre una ventana negra (el servidor) y el navegador. ");
            sb.Append("Para cerrar el showroom, cierre esa ventana.\n\n");
            sb.Append("En esta PC:  http://localhost:").Append(job.Port);
            foreach (string ip in Detect.LanAddresses().Take(2))
                sb.Append("\nEn el celular (misma Wi-Fi):  http://").Append(ip).Append(":").Append(job.Port);
            sb.Append("\n\n");
            if (job.FirewallOk) sb.Append("El firewall de Windows ya permite el acceso desde la red local.");
            else sb.Append("El firewall todavía no permite el acceso desde la red. Si el celular no abre la página, "
                + "acepte el aviso de Windows al abrir el showroom, o ejecute como administrador "
                + "«firewall-permitir.cmd» de la carpeta de instalación.");
            doneLabel.Text = sb.ToString();
            ShowPage(5);
        }

        void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (busy) { e.Cancel = true; return; }
            if (finished || page == 5 || opt.Snapshot != null) return;
            var r = MessageBox.Show(this, "¿Cancelar la instalación?", App.Name, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (r != DialogResult.Yes) e.Cancel = true;
        }

        void Snap(string folder, string name)
        {
            using (var bmp = new Bitmap(Width, Height))
            {
                DrawToBitmap(bmp, new Rectangle(0, 0, Width, Height));
                bmp.Save(Path.Combine(folder, name + ".png"), System.Drawing.Imaging.ImageFormat.Png);
            }
        }

        void MoveOffScreen()
        {
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            ShowInTaskbar = false;
        }

        // Prueba del asistente: lo recorre fuera de la pantalla con los mismos controladores que usa el usuario
        // e instala en /D= sin acceso en el escritorio, sin firewall y sin abrir el showroom al terminar.
        // Guarda cada página como PNG (y error.txt si falla). Devuelve 0 si la instalación terminó.
        public int RunTest(string folder)
        {
            Directory.CreateDirectory(folder);
            MoveOffScreen();
            testMode = true;
            int step = 0, result = 1;
            var timer = new System.Windows.Forms.Timer { Interval = 300 };
            timer.Tick += delegate
            {
                try
                {
                    if (step < 3)
                    {
                        Snap(folder, "prueba" + page);
                        Next();
                    }
                    else if (step == 3)
                    {
                        desktopCheck.Checked = false;
                        firewallCheck.Checked = false;
                        runCheck.Checked = false;
                        Snap(folder, "prueba3");
                        Next();
                    }
                    else if (step == 4)
                    {
                        Snap(folder, "prueba" + page);
                    }
                    else
                    {
                        if (busy) return;
                        timer.Stop();
                        Snap(folder, "prueba" + page + "-final");
                        if (testError != null) throw testError;
                        result = page == 5 ? 0 : 1;
                        if (page == 5) Next();
                        else { finished = true; Close(); }
                        return;
                    }
                    step++;
                }
                catch (Exception e)
                {
                    timer.Stop();
                    File.WriteAllText(Path.Combine(folder, "error.txt"), e.ToString(), new UTF8Encoding(false));
                    result = 1;
                    finished = true;
                    if (!busy) Close();
                }
            };
            Shown += delegate { timer.Start(); };
            Application.Run(this);
            return result;
        }

        // Prueba visual: guarda cada página como PNG sin mostrarla en pantalla
        public int SaveSnapshots(string folder)
        {
            Directory.CreateDirectory(folder);
            MoveOffScreen();
            Show();
            for (int i = 0; i < pages.Length; i++)
            {
                ShowPage(i);
                if (i == 4)
                {
                    bar.Value = 42;
                    progressLabel.Text = "Copiando archivos… incluidos/showroom/ejemplo.kn5";
                }
                if (i == 5)
                {
                    job = new InstallJob { InstallDir = App.DefaultInstallDir(), Desktop = true };
                    InstallDone(null);
                }
                Application.DoEvents();
                Snap(folder, "pagina" + i);
            }
            finished = true;
            Close();
            return 0;
        }
    }
#endif

#if UNINSTALLER
    static class Uninstaller
    {
        public static int Run(Options o)
        {
            try
            {
                if (o.RunDir == null)
                {
                    string dir = Path.GetDirectoryName(Application.ExecutablePath);
                    if (!File.Exists(Path.Combine(dir, App.Marker)))
                    {
                        if (!o.Silent) MessageBox.Show("No se encontró una instalación de Showroom Web Local en " + dir, App.Name);
                        return 1;
                    }
                    if (!o.Silent)
                    {
                        var r = MessageBox.Show("¿Desinstalar Showroom Web Local?\n\nSe borrará:\n" + dir
                            + "\n(incluye la caché de modelos y texturas).\n\nAssetto Corsa, Content Manager y sus autos no se tocan.",
                            App.Name, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                        if (r != DialogResult.Yes) return 0;
                    }
                    // Una copia temporal hace el trabajo para poder borrar esta carpeta
                    string tmp = Path.Combine(Path.GetTempPath(), "ShowroomWebLocal-desinstalar-" + Process.GetCurrentProcess().Id + ".exe");
                    File.Copy(Application.ExecutablePath, tmp, true);
                    var psi = new ProcessStartInfo(tmp, "/RUN=\"" + dir + "\"" + (o.Silent ? " /S" : ""));
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return 0;
                }
                return Remove(o.RunDir, o.Silent);
            }
            catch (Exception e)
            {
                if (!o.Silent) MessageBox.Show("No se pudo desinstalar: " + e.Message, App.Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        static int Remove(string dir, bool silent)
        {
            Thread.Sleep(1000);  // deja terminar al proceso que lanzó esta copia
            if (!File.Exists(Path.Combine(dir, App.Marker))) return 1;
            Ops.StopRunning(dir);
            // Solo se quitan el registro y los accesos directos de esta instalación
            string location = null;
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(App.UninstallKey))
                if (k != null) location = k.GetValue("InstallLocation") as string;
            bool registered = location != null && Detect.IsInside(location, dir) && Detect.IsInside(dir, location);
            string quitar = Path.Combine(dir, "firewall-quitar.cmd");
            if (!silent && Ops.FirewallRuleExists() && File.Exists(quitar))
            {
                var r = MessageBox.Show("¿Quitar también el permiso del firewall de Windows?\n(Windows pedirá permiso de administrador)",
                    App.Name, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (r == DialogResult.Yes) Ops.RunElevated(quitar);
            }
            foreach (string lnk in new[] { App.StartMenuLink(), App.DesktopLink() })
            {
                string target = Ops.ShortcutTarget(lnk);
                if (target == null || !Detect.IsInside(target, dir)) continue;
                try { File.Delete(lnk); }
                catch (Exception) { }
            }
            if (registered)
            {
                try { Registry.CurrentUser.DeleteSubKeyTree(App.UninstallKey, false); }
                catch (Exception) { }
            }
            foreach (string d in App.OwnDirs)
                try { Ops.DeleteDir(Path.Combine(dir, d)); }
                catch (Exception) { }
            foreach (string f in App.OwnFiles)
            {
                string path = Path.Combine(dir, f);
                for (int i = 0; i < 10 && File.Exists(path); i++)
                {
                    try { File.Delete(path); }
                    catch (Exception) { Thread.Sleep(500); }
                }
            }
            try { if (!Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir); }
            catch (Exception) { }
            if (!silent) MessageBox.Show("Showroom Web Local se desinstaló.", App.Name, MessageBoxButtons.OK, MessageBoxIcon.Information);
            // Borra esta copia temporal al salir
            try
            {
                var psi = new ProcessStartInfo("cmd.exe", "/c ping 127.0.0.1 -n 3 >nul & del /f /q \"" + Application.ExecutablePath + "\"");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process.Start(psi);
            }
            catch (Exception) { }
            return 0;
        }
    }
#endif
}

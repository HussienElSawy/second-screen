param(
    [switch]$Check,
    [switch]$CheckAvailable,
    [switch]$ManageDisplay,
    [switch]$AllowTouch,
    [switch]$TouchDryRun,
    [ValidateRange(1, 60)][int]$Fps = 30,
    [ValidateRange(20, 90)][int]$Quality = 80,
    [ValidateRange(25, 100)][int]$ScalePercent = 100
)

$ErrorActionPreference = 'Stop'
if ($TouchDryRun -and -not $AllowTouch) { throw 'TouchDryRun requires AllowTouch.' }
Add-Type -AssemblyName System.Drawing
$source = @'
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Threading;

public static class IpadVirtualCapture {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MONITORINFOEX {
        public int cbSize;
        public RECT rcMonitor, rcWork;
        public int dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct CURSORINFO {
        public int cbSize, flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ICONINFO {
        [MarshalAs(UnmanagedType.Bool)] public bool fIcon;
        public int xHotspot, yHotspot;
        public IntPtr hbmMask, hbmColor;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT {
        public int dx, dy;
        public uint mouseData, flags, time;
        public IntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT {
        public uint type;
        public INPUTUNION data;
    }

    delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool EnumDisplayDevices(string name, uint index, ref DISPLAY_DEVICE device, uint flags);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetCursorInfo(ref CURSORINFO info);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int width, int height,
        int step, IntPtr brush, int flags);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeWaitHandle CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetWaitableTimer(SafeWaitHandle timer, ref long dueTime, int period,
        IntPtr completion, IntPtr argument, bool resume);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeWaitHandle handle, uint milliseconds);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint count, INPUT[] inputs, int size);

    struct Display {
        public string Name;
        public Rectangle Bounds;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public ushort SpecVersion, DriverVersion, Size, DriverExtra;
        public uint Fields;
        public int X, Y;
        public uint Orientation, FixedOutput;
        public short Color, Duplex, YResolution, TTOption, Collate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string FormName;
        public ushort LogPixels;
        public uint BitsPerPel, Width, Height, DisplayFlags, Frequency;
        public uint ICMMethod, ICMIntent, MediaType, DitherType, Reserved1, Reserved2;
        public uint PanningWidth, PanningHeight;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string name, int index, ref DEVMODE mode);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int ChangeDisplaySettingsEx(string name, ref DEVMODE mode,
        IntPtr window, uint flags, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "ChangeDisplaySettingsExW")]
    static extern int ApplyDisplaySettings(string name, IntPtr mode,
        IntPtr window, uint flags, IntPtr parameter);

    static bool IsVirtual(DISPLAY_DEVICE device) {
        return device.DeviceID != null &&
            (String.Equals(device.DeviceID, @"ROOT\MTTVDD", StringComparison.OrdinalIgnoreCase) ||
             device.DeviceID.StartsWith(@"ROOT\MTTVDD\", StringComparison.OrdinalIgnoreCase));
    }

    static DISPLAY_DEVICE FindVirtualDevice() {
        DISPLAY_DEVICE found = new DISPLAY_DEVICE();
        int matches = 0;
        for (uint i = 0; ; i++) {
            DISPLAY_DEVICE device = new DISPLAY_DEVICE();
            device.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, i, ref device, 0)) break;
            if (!IsVirtual(device)) continue;
            if ((device.StateFlags & 4) != 0)
                throw new InvalidOperationException("The virtual display is primary; automatic control refused.");
            found = device;
            matches++;
        }
        if (matches != 1)
            throw new InvalidOperationException("Exactly one installed Virtual Display Driver display is required.");
        return found;
    }

    static DEVMODE ReadMode(string name, int index) {
        DEVMODE mode = new DEVMODE();
        mode.Size = (ushort)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettings(name, index, ref mode))
            throw new InvalidOperationException("Could not read the virtual display mode.");
        return mode;
    }

    public static void CheckAvailable() {
        SetProcessDPIAware();
        DISPLAY_DEVICE device = FindVirtualDevice();
        Console.WriteLine("{0}: virtual display available ({1}).", device.DeviceName,
            (device.StateFlags & 1) != 0 ? "active" : "disconnected");
    }

    static Dictionary<string, Rectangle> OtherDisplayBounds() {
        Dictionary<string, Rectangle> result = new Dictionary<string, Rectangle>();
        for (uint i = 0; ; i++) {
            DISPLAY_DEVICE device = new DISPLAY_DEVICE();
            device.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, i, ref device, 0)) break;
            if ((device.StateFlags & 1) == 0 || IsVirtual(device)) continue;
            DEVMODE mode = ReadMode(device.DeviceName, -1);
            result.Add(device.DeviceName, new Rectangle(mode.X, mode.Y, (int)mode.Width, (int)mode.Height));
        }
        return result;
    }

    static void SetDisplay(bool enabled, ref DEVMODE saved) {
        DISPLAY_DEVICE device = FindVirtualDevice();
        bool active = (device.StateFlags & 1) != 0;
        if (active == enabled) return;
        Dictionary<string, Rectangle> others = OtherDisplayBounds();
        DEVMODE mode;
        if (enabled) {
            mode = saved;
            if (mode.Width == 0 || mode.Height == 0) mode = ReadMode(device.DeviceName, -2);
            if (mode.Width == 0 || mode.Height == 0) {
                bool found = false;
                for (int i = 0; ; i++) {
                    DEVMODE candidate = new DEVMODE();
                    candidate.Size = (ushort)Marshal.SizeOf(typeof(DEVMODE));
                    if (!EnumDisplaySettings(device.DeviceName, i, ref candidate)) break;
                    if (candidate.Width != 1024 || candidate.Height != 768 || candidate.Frequency != 60) continue;
                    mode = candidate;
                    found = true;
                    break;
                }
                if (!found)
                    throw new InvalidOperationException("No saved mode or supported 1024x768 at 60 Hz mode; configure the virtual display in Windows first.");
            }
            if (mode.Width == 0 || mode.Height == 0 || mode.Width > 4096 || mode.Height > 4096 ||
                (long)mode.Width * mode.Height > 8294400)
                throw new InvalidOperationException("The saved virtual display resolution is unsafe.");
            int right = Int32.MinValue, top = 0;
            foreach (Rectangle bounds in others.Values) {
                if (bounds.Right > right) { right = bounds.Right; top = bounds.Top; }
            }
            if (right == Int32.MinValue)
                throw new InvalidOperationException("No other active display; automatic activation refused.");
            mode.X = right;
            mode.Y = top;
            mode.Fields = 0x20 | 0x40000 | 0x80000 | 0x100000 | 0x400000;
        } else {
            GetVirtualDisplay();
            saved = ReadMode(device.DeviceName, -1);
            mode = saved;
            mode.Width = mode.Height = 0;
            mode.Fields = 0x20 | 0x80000 | 0x100000;
        }
        mode.Size = (ushort)Marshal.SizeOf(typeof(DEVMODE));
        mode.DriverExtra = 0;
        // Stage and apply only this device; a global reset can apply unrelated pending changes.
        int result = ChangeDisplaySettingsEx(device.DeviceName, ref mode, IntPtr.Zero, 0x10000001, IntPtr.Zero);
        if (result == 0) result = ApplyDisplaySettings(device.DeviceName, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
        if (result != 0)
            throw new InvalidOperationException("Virtual display change failed: " + result);
        for (int attempt = 0; attempt < 30; attempt++) {
            DISPLAY_DEVICE current = FindVirtualDevice();
            if (((current.StateFlags & 1) != 0) == enabled) {
                Dictionary<string, Rectangle> after = OtherDisplayBounds();
                if (after.Count != others.Count)
                    throw new InvalidOperationException("Other displays changed during the virtual display transition.");
                foreach (KeyValuePair<string, Rectangle> item in others) {
                    Rectangle bounds;
                    if (!after.TryGetValue(item.Key, out bounds) || bounds != item.Value)
                        throw new InvalidOperationException("Other display geometry changed during the virtual display transition.");
                }
                if (enabled) GetVirtualDisplay();
                return;
            }
            Thread.Sleep(100);
        }
        throw new InvalidOperationException("Virtual display did not reach the requested state.");
    }

    public static void ManageDisplay() {
        SetProcessDPIAware();
        using (Mutex owner = new Mutex(false, @"Local\SecondScreenVirtualDisplay")) {
            bool acquired;
            try { acquired = owner.WaitOne(0); }
            catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) throw new InvalidOperationException("Another Second Screen server controls the virtual display.");
            DEVMODE saved = new DEVMODE();
            try {
                SetDisplay(false, ref saved);
                Console.WriteLine("READY");
                Console.Out.Flush();
                while (true) {
                    Task<string> input = Task.Run(() => Console.In.ReadLine());
                    if (!input.Wait(30000)) throw new InvalidOperationException("Display controller heartbeat timed out.");
                    string command = input.GetAwaiter().GetResult();
                    if (command == null || command == "QUIT") break;
                    if (command == "PING") continue;
                    if (command != "ENABLE" && command != "DISABLE")
                        throw new InvalidOperationException("Unknown display controller command.");
                    SetDisplay(command == "ENABLE", ref saved);
                    Console.WriteLine(command == "ENABLE" ? "ENABLED" : "DISABLED");
                    Console.Out.Flush();
                }
            } finally {
                try { SetDisplay(false, ref saved); }
                finally { owner.ReleaseMutex(); }
            }
        }
    }

    static Display GetVirtualDisplay() {
        string name = null;
        for (uint i = 0; ; i++) {
            DISPLAY_DEVICE device = new DISPLAY_DEVICE();
            device.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, i, ref device, 0)) break;
            if ((device.StateFlags & 1) == 0 || !IsVirtual(device)) continue;
            if ((device.StateFlags & 4) != 0) throw new InvalidOperationException("The virtual display is primary; refusing to capture it.");
            if (name != null) throw new InvalidOperationException("More than one virtual display is active; refusing to choose.");
            name = device.DeviceName;
        }
        if (name == null) throw new InvalidOperationException("No active Virtual Display Driver display was found.");

        Rectangle bounds = Rectangle.Empty;
        bool primary = false;
        int matches = 0;
        int monitorError = 0;
        List<Rectangle> otherBounds = new List<Rectangle>();
        MonitorCallback callback = delegate(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data) {
            MONITORINFOEX info = new MONITORINFOEX();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (!GetMonitorInfo(monitor, ref info)) {
                monitorError = Marshal.GetLastWin32Error();
                return false;
            }
            if (String.Equals(name, info.szDevice, StringComparison.OrdinalIgnoreCase)) {
                matches++;
                bounds = Rectangle.FromLTRB(info.rcMonitor.Left, info.rcMonitor.Top,
                    info.rcMonitor.Right, info.rcMonitor.Bottom);
                primary = (info.dwFlags & 1) != 0;
            } else {
                otherBounds.Add(Rectangle.FromLTRB(info.rcMonitor.Left, info.rcMonitor.Top,
                    info.rcMonitor.Right, info.rcMonitor.Bottom));
            }
            return true;
        };
        if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero)) {
            if (monitorError != 0) throw new Win32Exception(monitorError);
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        if (matches != 1 || primary || bounds.Width <= 0 || bounds.Height <= 0 ||
            bounds.Width > 4096 || bounds.Height > 4096 || (long)bounds.Width * bounds.Height > 8294400)
            throw new InvalidOperationException("The virtual display geometry is unavailable or unsafe.");
        foreach (Rectangle other in otherBounds)
            if (bounds.IntersectsWith(other))
                throw new InvalidOperationException("The virtual display overlaps another monitor; refusing to capture.");
        return new Display { Name = name, Bounds = bounds };
    }

    static void DrawCursor(Graphics graphics, Rectangle bounds) {
        CURSORINFO cursor = new CURSORINFO();
        cursor.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (!GetCursorInfo(ref cursor)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if ((cursor.flags & 1) == 0 || !bounds.Contains(cursor.ptScreenPos.X, cursor.ptScreenPos.Y)) return;
        ICONINFO icon;
        if (!GetIconInfo(cursor.hCursor, out icon)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            IntPtr dc = graphics.GetHdc();
            try {
                if (!DrawIconEx(dc, cursor.ptScreenPos.X - bounds.Left - icon.xHotspot,
                    cursor.ptScreenPos.Y - bounds.Top - icon.yHotspot, cursor.hCursor,
                    0, 0, 0, IntPtr.Zero, 3)) throw new Win32Exception(Marshal.GetLastWin32Error());
            } finally { graphics.ReleaseHdc(dc); }
        } finally {
            if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
            if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
        }
    }

    public static void Check() {
        SetProcessDPIAware();
        Display display = GetVirtualDisplay();
        Console.WriteLine("{0}: {1}x{2}", display.Name, display.Bounds.Width, display.Bounds.Height);
    }

    static void HandleTouch(string command, Display initial, bool dryRun) {
        string[] fields = command.Split(' ');
        int id, x0, y0, x1, y1;
        if (fields.Length != 6 || fields[0] != "T" ||
            !Int32.TryParse(fields[1], out id) || id < 1 ||
            !Int32.TryParse(fields[2], out x0) || x0 < 0 || x0 > 10000 ||
            !Int32.TryParse(fields[3], out y0) || y0 < 0 || y0 > 10000 ||
            !Int32.TryParse(fields[4], out x1) || x1 < 0 || x1 > 10000 ||
            !Int32.TryParse(fields[5], out y1) || y1 < 0 || y1 > 10000)
            throw new InvalidOperationException("Invalid touch command.");
        Display current = GetVirtualDisplay();
        if (current.Name != initial.Name || current.Bounds != initial.Bounds)
            throw new InvalidOperationException("The virtual display changed; touch stopped.");
        Rectangle bounds = initial.Bounds;
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
        int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        if (bounds.Width < 3 || bounds.Height < 3 || width < 3 || height < 3 ||
            width > 32768 || height > 32768 ||
            bounds.Left < left || bounds.Top < top ||
            bounds.Right > (long)left + width || bounds.Bottom > (long)top + height)
            throw new InvalidOperationException("The virtual desktop geometry is unsafe for touch.");
        int steps = x0 == x1 && y0 == y1 ? 1 : 10;
        INPUT[] inputs = new INPUT[steps + 1];
        for (int i = 0; i <= steps; i++) {
            long x = x0 + (long)(x1 - x0) * i / steps;
            long y = y0 + (long)(y1 - y0) * i / steps;
            int px = bounds.Left + 1 + (int)(x * (bounds.Width - 3) / 10000);
            int py = bounds.Top + 1 + (int)(y * (bounds.Height - 3) / 10000);
            inputs[i].type = 0;
            inputs[i].data.mouse.dx = (int)Math.Round((px - (double)left) * 65535 / (width - 1));
            inputs[i].data.mouse.dy = (int)Math.Round((py - (double)top) * 65535 / (height - 1));
            int mappedX = left + (int)Math.Round(inputs[i].data.mouse.dx * (width - 1.0) / 65535);
            int mappedY = top + (int)Math.Round(inputs[i].data.mouse.dy * (height - 1.0) / 65535);
            if (!bounds.Contains(mappedX, mappedY))
                throw new InvalidOperationException("Touch mapping left the virtual display.");
            inputs[i].data.mouse.flags = 0x8000 | 0x4000 | 0x0001 |
                (i == 0 ? 0x0002u : 0u) | (i == steps ? 0x0004u : 0u);
        }
        current = GetVirtualDisplay();
        if (current.Name != initial.Name || current.Bounds != initial.Bounds ||
            left != GetSystemMetrics(76) || top != GetSystemMetrics(77) ||
            width != GetSystemMetrics(78) || height != GetSystemMetrics(79))
            throw new InvalidOperationException("The virtual desktop changed; touch stopped.");
        if (dryRun) {
            Console.Error.WriteLine("TOUCH_BOUNDS " + id + " " + bounds.Left + " " + bounds.Top +
                " " + bounds.Right + " " + bounds.Bottom);
            foreach (INPUT item in inputs) {
                int px = left + (int)Math.Round(item.data.mouse.dx * (width - 1.0) / 65535);
                int py = top + (int)Math.Round(item.data.mouse.dy * (height - 1.0) / 65535);
                Console.Error.WriteLine("TOUCH_POINT " + id + " " + px + " " + py);
            }
            Console.Error.WriteLine("TOUCH " + id + " DRYRUN");
            return;
        }
        foreach (int key in new int[] { 1, 2, 4, 5, 6 })
            if ((GetAsyncKeyState(key) & 0x8000) != 0)
                throw new InvalidOperationException("A mouse button is already pressed; touch stopped.");
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != inputs.Length) {
            int error = Marshal.GetLastWin32Error();
            if (sent > 0) {
                INPUT[] release = new INPUT[] { inputs[inputs.Length - 1] };
                if (SendInput(1, release, Marshal.SizeOf(typeof(INPUT))) != 1)
                    throw new Win32Exception(Marshal.GetLastWin32Error(),
                        "Could not send all touch input or release the mouse button.");
            }
            throw new Win32Exception(error, "Could not send all touch input.");
        }
        Console.Error.WriteLine("TOUCH " + id + " OK");
    }

    public static void Run(int fps, int quality, int scalePercent, bool allowTouch, bool touchDryRun) {
        SetProcessDPIAware();
        Display initial = GetVirtualDisplay();
        ImageCodecInfo jpeg = null;
        foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
            if (codec.MimeType == "image/jpeg") jpeg = codec;
        if (jpeg == null) throw new InvalidOperationException("JPEG encoding is unavailable.");
        ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
        Task stop = Task.Run(() => {
            string line;
            while ((line = Console.In.ReadLine()) != null && line.Length != 0) {
                if (!allowTouch) throw new InvalidOperationException("Touch is disabled.");
                commands.Enqueue(line);
            }
        });
        Stream output = Console.OpenStandardOutput();
        SafeWaitHandle timer = null;
        if (fps > 30) {
            timer = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x100002);
            if (timer.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                timer.Dispose();
                throw new Win32Exception(error, "High-resolution timer is unavailable; choose 30 FPS or less.");
            }
        }
        using (timer)
        using (EncoderParameters parameters = new EncoderParameters(1))
        using (Bitmap bitmap = new Bitmap(initial.Bounds.Width, initial.Bounds.Height, PixelFormat.Format24bppRgb))
        using (Graphics graphics = Graphics.FromImage(bitmap))
        using (Bitmap scaledBitmap = scalePercent == 100 ? null : new Bitmap(
            Math.Max(1, initial.Bounds.Width * scalePercent / 100),
            Math.Max(1, initial.Bounds.Height * scalePercent / 100), PixelFormat.Format24bppRgb))
        using (Graphics scaledGraphics = scaledBitmap == null ? null : Graphics.FromImage(scaledBitmap)) {
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
            if (scaledGraphics != null) {
                scaledGraphics.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
                scaledGraphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
            }
            Stopwatch frameTimer = new Stopwatch();
            while (!stop.IsCompleted) {
                frameTimer.Restart();
                string command;
                while (commands.TryDequeue(out command)) HandleTouch(command, initial, touchDryRun);
                Display current = GetVirtualDisplay();
                if (current.Name != initial.Name || current.Bounds != initial.Bounds)
                    throw new InvalidOperationException("The virtual display changed; capture stopped.");
                graphics.CopyFromScreen(initial.Bounds.Location, Point.Empty, initial.Bounds.Size);
                current = GetVirtualDisplay();
                if (current.Name != initial.Name || current.Bounds != initial.Bounds)
                    throw new InvalidOperationException("The virtual display changed during capture; frame discarded.");
                DrawCursor(graphics, initial.Bounds);
                using (MemoryStream frame = new MemoryStream()) {
                    Bitmap outputBitmap = bitmap;
                    if (scaledGraphics != null) {
                        scaledGraphics.DrawImage(bitmap, new Rectangle(0, 0, scaledBitmap.Width, scaledBitmap.Height),
                            0, 0, bitmap.Width, bitmap.Height, GraphicsUnit.Pixel);
                        outputBitmap = scaledBitmap;
                    }
                    outputBitmap.Save(frame, jpeg, parameters);
                    if (frame.Length > 4 * 1024 * 1024) throw new InvalidOperationException("Encoded frame is too large.");
                    byte[] data = frame.ToArray();
                    byte[] length = BitConverter.GetBytes(data.Length);
                    output.Write(length, 0, length.Length);
                    output.Write(data, 0, data.Length);
                    output.Flush();
                }
                long remaining = Stopwatch.Frequency / fps - frameTimer.ElapsedTicks;
                if (remaining > 0 && timer != null) {
                    long dueTime = -Math.Max(1L, (long)Math.Ceiling(remaining * (10000000.0 / Stopwatch.Frequency)));
                    if (!SetWaitableTimer(timer, ref dueTime, 0, IntPtr.Zero, IntPtr.Zero, false))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not set the frame timer.");
                    uint result = WaitForSingleObject(timer, 1000);
                    if (result != 0) throw new InvalidOperationException("The frame timer wait failed: " + result);
                } else if (remaining > 0) {
                    int delay = (int)(remaining * 1000 / Stopwatch.Frequency);
                    if (delay > 0) stop.Wait(delay);
                }
            }
            stop.GetAwaiter().GetResult();
        }
    }
}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Drawing
if ($CheckAvailable) { [IpadVirtualCapture]::CheckAvailable() }
elseif ($ManageDisplay) { [IpadVirtualCapture]::ManageDisplay() }
elseif ($Check) { [IpadVirtualCapture]::Check() }
else { [IpadVirtualCapture]::Run($Fps, $Quality, $ScalePercent, $AllowTouch.IsPresent, $TouchDryRun.IsPresent) }

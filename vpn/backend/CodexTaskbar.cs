using System.Runtime.InteropServices;

namespace CampusLink;

internal static class CodexTaskbar
{
    private static readonly PropertyKey AppIdKey = new()
    {
        Format = new Guid("9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3"), Id = 5
    };

    internal static async Task<bool> Apply(Process child, string appId)
    {
        var deadline = Stopwatch.StartNew();
        try
        {
            while (deadline.Elapsed < TimeSpan.FromSeconds(18))
            {
                child.Refresh();
                if (child.HasExited) return false;
                var window = child.MainWindowHandle;
                if (window != IntPtr.Zero)
                {
                    GetWindowThreadProcessId(window, out uint owner);
                    if (owner == child.Id)
                    {
                        try { if (SetMissingAppId(window, appId)) return true; }
                        catch (Exception ex) when (ex is ExternalException or ArgumentException) { }
                    }
                }
                await Task.Delay(250);
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or ExternalException or ArgumentException) { }
        return false;
    }

    private static bool SetMissingAppId(IntPtr window, string appId)
    {
        var iid = typeof(IPropertyStore).GUID;
        SHGetPropertyStoreForWindow(window, ref iid, out var store);
        var key = AppIdKey;
        try
        {
            store.GetValue(ref key, out var existing);
            try
            {
                // Leave an explicit ID chosen by Codex intact.
                if (existing.Type != 0) return true;
            }
            finally { PropVariantClear(ref existing); }

            var value = new PropVariant { Type = 31, Value = Marshal.StringToCoTaskMemUni(appId) };
            try { store.SetValue(ref key, ref value); store.Commit(); }
            finally { PropVariantClear(ref value); }
            return true;
        }
        finally { Marshal.ReleaseComObject(store); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey { public Guid Format; public uint Id; }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropVariant
    {
        public ushort Type, Reserved1, Reserved2, Reserved3;
        public IntPtr Value, Extra;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant value);
        void SetValue(ref PropertyKey key, ref PropVariant value);
        void Commit();
    }

    [DllImport("shell32.dll", PreserveSig = false)]
    private static extern void SHGetPropertyStoreForWindow(IntPtr window, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant value);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
}

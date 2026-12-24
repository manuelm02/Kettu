// close.mjs <executable>: on Windows, press a window's own close button under each choice of Settings › General and see what happens
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const [, , app, ...first] = process.argv, wait = (ms) => new Promise((r) => setTimeout(r, ms)); let bad = 0
const ps = join(mkdtempSync(join(tmpdir(), 'kcl-')), 'w.ps1')
writeFileSync(ps, `param([int]$id, [string]$do)
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
public static string[] List(uint id, bool close) { var r = new List<string>(); EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p != id) return true; var c = new StringBuilder(99); GetClassName(h, c, 99); if (c.ToString() != "Chrome_WidgetWin_1") return true; var t = new StringBuilder(99); GetWindowText(h, t, 99); bool v = IsWindowVisible(h); r.Add(t + "|visible=" + v + "|minimized=" + IsIconic(h)); if (close && v) PostMessage(h, 0x0112, (IntPtr)0xF060, IntPtr.Zero); return true; }, IntPtr.Zero); return r.ToArray(); } }
"@
[W]::List($id, $do -eq 'close')`)
const windows = (pid, act = 'list') => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-id', String(pid), '-do', act], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/).filter(Boolean)
const CASES = { quit: { background: false, minimizeOnClose: false }, hide: { background: true, minimizeOnClose: false }, minimize: { background: true, minimizeOnClose: true } }
for (const [name, general] of Object.entries(CASES)) {
  const data = mkdtempSync(join(tmpdir(), 'kcd-')); mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ version: 1, general: { language: 'en', trayIcon: true, ...general }, onboarding: { done: true }, updates: { automatic: 'off' } }))
  const child = spawn(app, [...first, `--user-data-dir=${data}`], { stdio: 'ignore' }); let exited = false; child.on('exit', () => { exited = true })
  let seen = []; for (let i = 0; i < 60 && !exited; i++) { seen = windows(child.pid); if (seen.some((w) => w.includes('visible=True'))) break; await wait(500) }
  await wait(5000); windows(child.pid, 'close'); for (let i = 0; i < 20 && !exited; i++) await wait(500)
  const after = exited ? [] : windows(child.pid)
  const ok = name === 'quit' ? exited : name === 'hide' ? !exited && !after.some((w) => w.includes('visible=True')) : !exited && after.some((w) => w.includes('visible=True|minimized=True'))
  if (!ok || !seen.length) bad++
  console.log(`${ok && seen.length ? 'PASS' : 'FAIL'} close button, ${name}: before ${JSON.stringify(seen)}; after ${exited ? 'the app quit' : JSON.stringify(after)}`)
  if (!exited) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']); await wait(1500)
}
console.log(bad ? `FAILED: ${bad}` : 'PASSED'); process.exit(bad ? 1 : 0)

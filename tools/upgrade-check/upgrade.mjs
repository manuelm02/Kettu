// upgrade.mjs <old executable> <new executable>: start the old Kettu in a throwaway profile, leave state in it, start the
// new one on the same profile twice, then the old one again. Fails when anything the window kept on this device is lost.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const { chromium } = createRequire(join(process.env.PW_ROOT ?? process.cwd(), 'package.json'))('playwright-core')
const [, , oldApp, newApp] = process.argv
const root = mkdtempSync(join(tmpdir(), 'kup-')), home = join(root, 'home'), data = join(root, 'data')
mkdirSync(home, { recursive: true }); mkdirSync(data, { recursive: true })
writeFileSync(join(data, 'settings.json'), JSON.stringify({ version: 1, general: { language: 'en' }, onboarding: { done: true }, updates: { automatic: 'off' } }))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let bad = 0
const say = (ok, name, more = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${more ? '  ' + more : ''}`) }
const kill = (child) => process.platform === 'win32' ? spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']) : (() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} })()
let port = 20000 + Math.floor(Math.random() * 20000)
async function run(app, name, use) {
  port++
  const t = Date.now()
  const child = spawn(app, [`--user-data-dir=${data}`, '--use-mock-keychain', `--remote-debugging-port=${port}`], { env: process.platform === 'win32' ? process.env : { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  let exited = false; child.on('exit', () => { exited = true })
  try {
    // Asked over HTTP: a packaged Windows app writes nothing to the console it was started from.
    let up = false
    for (let i = 0; i < 180 && !up; i++) { if (exited) throw new Error('the app exited'); up = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false); if (!up) await wait(250) }
    if (!up) throw new Error('no debugging port in 45 s')
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    let page
    for (let i = 0; i < 240 && !page; i++) { for (const p of browser.contexts().flatMap((c) => c.pages())) if (/index\.html/.test(p.url()) && await p.locator('[data-kettu-region="sidebar"]').count().catch(() => 0)) page = p; if (!page) await wait(250) }
    if (!page) throw new Error('no main window')
    const errors = []; page.on('pageerror', (e) => errors.push(e.message)); page.on('crash', () => errors.push('crashed'))
    await page.locator('[data-kettu-region="composer"]').first().waitFor({ timeout: 30_000 })
    console.log(`--- ${name}: ${page.url().replace(/^(file:\/\/).*\//, '$1…/')} shown after ${Date.now() - t} ms`)
    await use(page)
    say(errors.length === 0, `${name}: no page errors`, errors.join(' | ').slice(0, 300))
    // The app's own quit, so what is in memory is written as on a real quit.
    const session = await browser.newBrowserCDPSession(); await session.send('Browser.close').catch(() => {})
    for (let i = 0; i < 60 && !exited; i++) await wait(250)
    say(exited, `${name}: quits by itself`)
  } catch (e) { say(false, name, e.message) } finally { if (!exited) kill(child); await wait(1500) }
}
const all = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)))
const DRAFT = 'A draft from before the update 草稿 ✅'
const EXTRA = { 'upgrade-check-big': 'x'.repeat(1_500_000), 'upgrade-check-odd': 'a\u2028b\u2029"\\</script>' }
const typeDraft = async (page, text) => { const box = page.locator('[data-kettu-region="composer"] [contenteditable="true"], [data-kettu-region="composer"] textarea').first(); await box.click(); await page.keyboard.insertText(text); await wait(2500) }
const shown = async (page, text) => { await wait(1500); return (await page.locator('[data-kettu-region="composer"]').first().innerText()).includes(text) || await page.locator('[data-kettu-region="composer"] textarea').first().inputValue().then((v) => v.includes(text), () => false) }
let before = {}
await run(oldApp, 'old version', async (page) => { await typeDraft(page, DRAFT); await page.evaluate((e) => { for (const [k, v] of Object.entries(e)) localStorage.setItem(k, v) }, EXTRA); await wait(800); before = await all(page); console.log(`    ${Object.keys(before).length} items, ${JSON.stringify(before).length} characters`) })
for (const turn of [1, 2]) await run(newApp, `new version, start ${turn}`, async (page) => {
  say(!page.url().startsWith('file:'), 'loads over the app scheme', page.url().slice(0, 40))
  const now = await all(page)
  const lost = Object.keys(before).filter((k) => !(k in now)), changed = Object.keys(EXTRA).filter((k) => now[k] !== EXTRA[k])
  say(lost.length === 0 && changed.length === 0, 'keeps what the window stored', `${Object.keys(now).length} items; lost ${JSON.stringify(lost)} changed ${JSON.stringify(changed)}`)
  say(await shown(page, DRAFT), 'shows the draft')
})
await run(oldApp, 'old version again', async (page) => { say(await shown(page, DRAFT), 'the earlier version still finds its own draft') })
try { for (const f of readdirSync(join(data, 'logs')).filter((n) => /log$/.test(n))) for (const l of readFileSync(join(data, 'logs', f), 'utf8').split('\n')) if (/over its scheme|local state|storage page|moved .*items|Could not move/i.test(l)) console.log('log:', l.replaceAll(root, '…').slice(0, 220)) } catch (e) { console.log('no logs:', e.code) }
rmSync(root, { recursive: true, force: true, maxRetries: 5 })
if (bad && process.platform === 'win32') console.log(spawnSync('tasklist', { encoding: 'utf8' }).stdout.split('\n').filter((l) => /kettu/i.test(l)).join('\n'))
console.log(bad ? `FAILED: ${bad}` : 'PASSED'); process.exit(bad ? 1 : 0)

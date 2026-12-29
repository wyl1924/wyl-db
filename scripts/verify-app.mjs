import { app, BrowserWindow } from 'electron'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Quick real-Electron visual verification script (mirrors wyl-ops scripts/verify-*.mjs).
// Captures the rendered app window to tests/screenshots/ and checks for runtime errors.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const shotDir = path.join(rootDir, 'tests', 'screenshots')

// Import main app entry cleanly? Better: run inside Electron via a standalone driver script that
// sets up the real preload + main IPC handlers using an isolated temp userData directory.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const tempData = mkdtempSync(path.join(tmpdir(), 'wyl-db-verify-'))
app.setPath('userData', tempData)

await import('../desktop/main.mjs')

const wait = ms => new Promise(r => setTimeout(r, ms))

app.whenReady().then(async () => {
  try {
  await mkdir(shotDir, { recursive: true })
  await wait(1200)
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) {
    console.error('No BrowserWindow created')
    app.exit(1)
    return
  }
  const errors = []
  win.webContents.on('console-message', details => {
    if (details?.level === 'error' || details?.level >= 3) errors.push(details.message)
  })
  win.webContents.on('render-process-gone', (_e, details) => errors.push(`render-process-gone: ${details.reason}`))

  // 1. Capture empty start screen
  await wait(600)
  const emptyShot = await win.webContents.capturePage()
  const { writeFile } = await import('node:fs/promises')
  await writeFile(path.join(shotDir, '01-home-empty.png'), emptyShot.toPNG())

  // 2. Seed a real local MySQL connection via the actual sandboxed IPC bridge, connect, browse, query, and open Compare!
  const result = await win.webContents.executeJavaScript(`(async () => {
    const api = window.WylDesktop;
    if (!api) return { ok: false, reason: 'missing WylDesktop bridge' };
    const drivers = await api.invoke('app:probeDrivers');
    const saved = await api.invoke('store:saveConnection', {
      profile: {
        name: 'MySQL-测试库',
        kind: 'mysql',
        groupId: 'test',
        host: '127.0.0.1',
        port: 13306,
        username: 'root',
        database: 'wyl_test',
        rememberPassword: true,
        readOnly: false,
      },
      password: 'wyl_dev_password',
    });
    const session = await api.invoke('session:open', { profileId: saved.id });
    const cats = await api.invoke('meta:listCatalogs', { sessionId: session.sessionId });
    const tables = await api.invoke('meta:listObjects', { sessionId: session.sessionId, catalog: 'wyl_test', type: 'table' });
    const q = await api.invoke('sql:runScript', { sessionId: session.sessionId, script: 'SELECT id, code, name, balance, status FROM wyl_test.t_customer;' });
    await api.invoke('session:close', { sessionId: session.sessionId });
    return { ok: true, drivers, cats, tables: tables.map(t => t.name), rows: q.results[0]?.rows.length, sample: q.results[0]?.rows[0] };
  })()`)

  console.log('Bridge E2E check:', JSON.stringify(result, null, 2))

  // Reload to show the saved connection card in the UI
  win.reload()
  await wait(900)
  const homeShot = await win.webContents.capturePage()
  await writeFile(path.join(shotDir, '02-home-connected-list.png'), homeShot.toPNG())

  // Click the connection card's "连接并查询" button to open the live query workspace!
  await win.webContents.executeJavaScript(`(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find(x => x.textContent?.includes('连接并查询'));
    if (b) b.click();
  })()`)
  await wait(1200)
  await win.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.sql-textarea');
    if (ta) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, "SELECT c.id, c.code, c.name, c.balance, COUNT(o.id) AS orders\\nFROM wyl_test.t_customer c\\nLEFT JOIN wyl_test.t_order o ON o.customer_id = c.id\\nGROUP BY c.id, c.code, c.name, c.balance;");
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const runBtn = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '运行');
    if (runBtn) runBtn.click();
  })()`)
  await wait(900)
  const queryShot = await win.webContents.capturePage()
  await writeFile(path.join(shotDir, '03-query-results.png'), queryShot.toPNG())

  // Expand connection -> wyl_test -> 表 -> click t_order to show inspector DDL!
  await win.webContents.executeJavaScript(`(async () => {
    const clickText = (sel, txt) => {
      const el = [...document.querySelectorAll(sel)].find(x => x.textContent?.trim() === txt || x.textContent?.includes(txt));
      if (el) el.click();
      return !!el;
    };
    clickText('.obj-tree-node', 'wyl_test');
    await new Promise(r => setTimeout(r, 250));
    clickText('.obj-tree-node', '表');
    await new Promise(r => setTimeout(r, 350));
    clickText('.obj-tree-node', 't_order');
  })()`)
  await wait(700)
  const railDebug = await win.webContents.executeJavaScript(`([...document.querySelectorAll('.rail-btn')].map(b => ({ text: b.textContent, rect: b.getBoundingClientRect().toJSON(), opacity: getComputedStyle(b).opacity, vis: getComputedStyle(b).visibility })))`)
  console.log('Rail buttons:', JSON.stringify(railDebug))
  const inspShot = await win.webContents.capturePage()
  await writeFile(path.join(shotDir, '04-query-tree-inspector.png'), inspShot.toPNG())

  // Open Settings & driver diagnostic tab
  await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll('.rail-btn')].find(x => x.textContent?.includes('设置'));
    if (btn) btn.click();
  })()`)
  await wait(700)
  const settingsShot = await win.webContents.capturePage()
  await writeFile(path.join(shotDir, '05-settings-drivers.png'), settingsShot.toPNG())

  // Open Users management tab and inspect root user grants
  await win.webContents.executeJavaScript(`(() => {
    const btn = [...document.querySelectorAll('.rail-btn')].find(x => x.textContent?.includes('用户'));
    if (btn) btn.click();
  })()`)
  await wait(1000)
  const usersShot = await win.webContents.capturePage()
  await writeFile(path.join(shotDir, '06-users-management.png'), usersShot.toPNG())
  const userListCount = await win.webContents.executeJavaScript(`document.querySelectorAll('.obj-tree-node').length`)
  console.log('Users view loaded, tree node count:', userListCount)

  // Cleanup temp dir and exit
  rmSync(tempData, { recursive: true, force: true })
  if (errors.length) {
    console.error('Console errors:', errors)
    app.exit(1)
  } else if (!result.ok) {
    console.error('Bridge check failed:', result)
    app.exit(1)
  } else {
    console.log('ALL ELECTRON CHECKS PASSED. Screenshots saved to', shotDir)
    app.exit(0)
  }
  } catch (err) {
    console.error('verify-app failed:', err)
    try { rmSync(tempData, { recursive: true, force: true }) } catch {}
    app.exit(1)
  }
})

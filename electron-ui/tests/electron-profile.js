import { app } from 'electron'
const { sessions, windows } = await import('../dist/main.js')
process.on('SIGTERM', () => app.quit())
const ready = async instance => { try { return !!(await instance.sessions.request('session.status')).result } catch { return false } }
app.whenReady().then(async () => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await ready({ sessions })) {
      console.log('PROFILE_READY')
      // Later launches for this profile open their windows in this process.
      let reported = 1
      setInterval(async () => {
        const count = (await Promise.all(windows.instances.map(ready))).filter(Boolean).length
        if (count !== reported) { reported = count; console.log(`PROFILE_WINDOWS ${count}`) }
      }, 50)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  console.error('profile startup timeout')
  app.exit(1)
})

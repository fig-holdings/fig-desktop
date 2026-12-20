import net from 'node:net'
import { spawn } from 'node:child_process'

// A stand-in for the system ssh client in devices tests: the "remote" Mac is this one with HOME=FAKE_SSH_HOME.
// `-N -L <socket path>:127.0.0.1:R` forwards a Unix socket to a loopback port; otherwise the command after the host runs in sh.
// FAKE_SSH_FAIL=permission makes every call fail like a refused key.
const args = process.argv.slice(2)
// It ends with its parent (checked every 0.5 s): when Fig or the test is force-ended, no stand-in forward is left behind.
const parent = process.ppid
let child
setInterval(() => {
  let gone = process.ppid !== parent || process.ppid === 1
  if (!gone) try { process.kill(parent, 0) } catch (error) { gone = error.code === 'ESRCH' }
  if (gone) { child?.kill(); process.exit(0) }
}, 500).unref()
if (process.env.FAKE_SSH_FAIL === 'permission') { process.stderr.write('user@host: Permission denied (publickey).\n'); process.exit(255) }
const dash = args.indexOf('--')
if (dash < 0 || !args[dash + 1] || args[dash + 1].startsWith('-')) { process.stderr.write('fake-ssh: no host\n'); process.exit(255) }
if (!args.includes('BatchMode=yes')) { process.stderr.write('fake-ssh: BatchMode missing\n'); process.exit(255) }
const command = args.slice(dash + 2)
if (args.includes('-N')) {
  const spec = args[args.indexOf('-L') + 1]
  const match = /^(\/[^:]+):127\.0\.0\.1:(\d+)$/.exec(spec ?? '')
  if (!match) { process.stderr.write('fake-ssh: bad forward\n'); process.exit(255) }
  const [, local, remote] = match
  const server = net.createServer(socket => {
    const upstream = net.connect(Number(remote), '127.0.0.1')
    socket.pipe(upstream).pipe(socket)
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  server.on('error', error => { process.stderr.write('bind: ' + error.message + '\n'); process.exit(255) })
  server.listen(local)
  process.on('SIGTERM', () => process.exit(0))
} else {
  child = spawn('/bin/sh', ['-c', command.join(' ')], { env: { ...process.env, HOME: process.env.FAKE_SSH_HOME }, stdio: 'inherit' })
  child.on('close', code => process.exit(code ?? 1))
}

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { inviteRuntime, lockedInstallEnvironment, npmRegistries } from '../app/main/managed-node'

test('invite npm uses official fallback and ignores user config and inherited tokens', async t => {
  const [mirror, official] = npmRegistries('CN')
  assert.equal(new URL(mirror).hostname, 'registry.npmmirror.com')
  assert.deepEqual(npmRegistries('GB'), [official])
  const home = await mkdtemp(join(tmpdir(), 'fig-npm-config-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const environment = lockedInstallEnvironment({ HOME: home, PATH: '/usr/bin', HTTPS_PROXY: 'http://localhost:8080',
    NPM_CONFIG_USERCONFIG: '/custom/npmrc', NODE_AUTH_TOKEN: 'fixture-token', GH_TOKEN: 'fixture-token', NODE_OPTIONS: '--require=fixture' }, mirror)
  assert.equal(environment.npm_config_userconfig, '/var/empty/fig-desktop-npmrc')
  assert.equal(environment.npm_config_globalconfig, '/dev/null')
  assert.equal(environment.npm_config_registry, mirror)
  assert.equal(environment.HTTPS_PROXY, 'http://localhost:8080')
  for (const key of ['NPM_CONFIG_USERCONFIG', 'NODE_AUTH_TOKEN', 'GH_TOKEN', 'NODE_OPTIONS']) assert.equal(environment[key], undefined)
  if (process.platform === 'darwin') {
    const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'npm')
    const version = execFileSync(process.execPath, [npm, '--version'], { cwd: '/var/empty', env: environment, encoding: 'utf8' })
    assert.match(version.trim(), /^\d+\.\d+\.\d+$/)
  }
})

test('invite rejects a bad archive, falls back, and reuses only the completed Node install', {
  skip: process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'fig-managed-node-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const version = 'v24.90.0'
  const architecture = process.arch
  const stem = `node-${version}-darwin-${architecture}`
  const bin = join(temp, stem, 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'node'), `#!/bin/sh\ncase "$1" in\n  --version) echo '${version}';;\n  -p) echo '${architecture} 137';;\n  *) echo '11.19.1';;\nesac\n`, { mode: 0o755 })
  // As in a Node download: bin/npm and bin/npx link to npm's own scripts.
  const npmBin = join(temp, stem, 'lib', 'node_modules', 'npm', 'bin')
  await mkdir(npmBin, { recursive: true })
  for (const name of ['npm', 'npx']) {
    await writeFile(join(npmBin, `${name}-cli.js`), 'fixture')
    await symlink(`../lib/node_modules/npm/bin/${name}-cli.js`, join(bin, name))
  }
  const tar = join(temp, 'fixture.tar.gz')
  execFileSync('/usr/bin/tar', ['-czf', tar, '-C', temp, stem])
  const archive = await readFile(tar)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const hosts: string[] = []
  const options = {
    root: join(temp, 'cache'), country: 'CN', signal: new AbortController().signal,
    environment: { HOME: temp, NVM_DIR: temp, PATH: '/usr/bin:/bin' },
    release: { version, sha256: { arm64: architecture === 'arm64' ? sha256 : '', x64: architecture === 'x64' ? sha256 : '', 'win-x64': '' } },
    onDownload: (host: string) => hosts.push(host),
    fetchArchive: (async (url, init) => {
      assert.equal(init?.credentials, 'omit')
      assert.equal(init?.redirect, 'error')
      assert.ok(new URL(url.toString()).pathname.endsWith(`/${version}/${stem}.tar.gz`))
      return new Response(new URL(url.toString()).hostname === 'nodejs.org' ? new Uint8Array(archive) : 'corrupt archive')
    }) as typeof fetch
  }
  const first = await inviteRuntime(options)
  assert.deepEqual(hosts, ['mirrors.huaweicloud.com', 'nodejs.org'])
  assert.equal(first.source, 'download')
  assert.equal(first.abi, '137')
  assert.deepEqual(await readdir(options.root), [stem])
  const cached = await inviteRuntime(options)
  assert.equal(cached.source, 'cache')
  assert.equal(cached.node, first.node)
  assert.equal(hosts.length, 2)
})

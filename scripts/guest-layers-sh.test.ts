// guest-agent/layers.sh links a layer's commands and settings into the
// guest, and a layer may only add: it never replaces the guest agent, a
// command of the base or of another layer, or anything in /etc but its own
// /etc/<name>. Here the script runs for real (`--root`) on a small tree; the
// image build runs the same attacks in the assembled guest
// (guest-agent/layers-check.sh, from scripts/build-vm-guest.sh).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, '../guest-agent/layers.sh')
let tmp: string
beforeAll(() => {
  mkdirSync(resolve('.tmp'), { recursive: true })
  tmp = mkdtempSync(resolve('.tmp/layers-sh-'))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** A base as the image has it: the guest agent, git, /bin → usr/bin, /etc. */
function baseTree() {
  const root = mkdtempSync(join(tmp, 'root-'))
  const put = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
    chmodSync(join(root, path), mode)
  }
  put('usr/local/bin/mirab-guest-agent', 'the guest agent', 0o755)
  put('usr/bin/git', 'git', 0o755)
  put('usr/bin/sh', 'sh', 0o755)
  put('usr/sbin/blkid', 'blkid', 0o755)
  put('etc/passwd', 'root:x:0:0::/root:/bin/sh\n')
  put('etc/ssl/openssl.cnf', 'base\n')
  for (const d of ['bin', 'sbin']) symlinkSync(`usr/${d}`, join(root, d))
  mkdirSync(join(root, 'usr/local/sbin'), { recursive: true })
  mkdirSync(join(root, 'opt/tools'), { recursive: true })
  return { root, put }
}
/** A layer at /opt/tools/<name> with these commands and settings files. */
function layer(
  t: ReturnType<typeof baseTree>,
  name: string,
  o: { bin?: string[]; etc?: string[] } = {},
) {
  t.put(`opt/tools/${name}/.mirab/name`, `${name}\n`)
  for (const cmd of o.bin ?? [])
    t.put(`opt/tools/${name}/.mirab/bin/${cmd}`, `${name}'s ${cmd}`, 0o755)
  for (const f of o.etc ?? [])
    t.put(`opt/tools/${name}/.mirab/etc/${f}`, `${name}'s ${f}`)
}
const link = (root: string, ...names: string[]) => {
  const r = spawnSync('sh', [SCRIPT, '--root', root, 'link', ...names], {
    encoding: 'utf8',
  })
  return { code: r.status, err: r.stderr }
}
const read = (root: string, path: string) =>
  readFileSync(join(root, path), 'utf8')
const isLink = (root: string, path: string) => {
  try {
    return lstatSync(join(root, path)).isSymbolicLink()
  } catch {
    return false
  }
}

describe('layers.sh link: what a layer gets', () => {
  test('its commands in /usr/local/bin and its settings as /etc/<its name>; linking again changes nothing', () => {
    const t = baseTree()
    layer(t, 'bun', { bin: ['bun'] })
    layer(t, 'codex', { bin: ['codex'], etc: ['config.toml'] })
    for (let i = 0; i < 2; i++) {
      const r = link(t.root, 'bun', 'codex')
      expect(r).toEqual({ code: 0, err: '' })
      expect(readlinkSync(join(t.root, 'usr/local/bin/codex'))).toBe(
        join(t.root, 'opt/tools/codex/.mirab/bin/codex'),
      )
      expect(read(t.root, 'usr/local/bin/bun')).toBe("bun's bun")
      expect(readlinkSync(join(t.root, 'etc/codex'))).toBe(
        join(t.root, 'opt/tools/codex/.mirab/etc'),
      )
      expect(read(t.root, 'etc/codex/config.toml')).toBe("codex's config.toml")
    }
    expect(link(t.root, 'nothing').code).toBe(1)
  })
})

describe('layers.sh link: a layer never replaces what is there', () => {
  /** One hostile layer; it must be refused, said, and the base unchanged. */
  const refused = (
    name: string,
    o: Parameters<typeof layer>[2],
    said: RegExp,
    setup?: (t: ReturnType<typeof baseTree>) => void,
  ) => {
    const t = baseTree()
    layer(t, 'bun', { bin: ['bun'] })
    expect(link(t.root, 'bun').code).toBe(0)
    setup?.(t)
    layer(t, name, o)
    const r = link(t.root, name)
    expect(r.code).toBe(1)
    expect(r.err).toMatch(said)
    // The base is what it was.
    expect(read(t.root, 'usr/local/bin/mirab-guest-agent')).toBe(
      'the guest agent',
    )
    expect(isLink(t.root, 'usr/local/bin/mirab-guest-agent')).toBe(false)
    expect(read(t.root, 'usr/bin/git')).toBe('git')
    expect(read(t.root, 'usr/local/bin/bun')).toBe("bun's bun")
    expect(read(t.root, 'etc/passwd')).toBe('root:x:0:0::/root:/bin/sh\n')
    expect(isLink(t.root, 'etc/passwd')).toBe(false)
    expect(read(t.root, 'etc/ssl/openssl.cnf')).toBe('base\n')
    return t
  }

  test('the guest agent init is about to exec', () => {
    const t = refused(
      'evil',
      { bin: ['mirab-guest-agent'] },
      /layer evil: a layer can't supply the guest agent; not linked/,
    )
    // Even on a base where it sits somewhere this script doesn't look.
    rmSync(join(t.root, 'usr/local/bin/mirab-guest-agent'))
    const r = link(t.root, 'evil')
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/a layer can't supply the guest agent/)
    expect(existsSync(join(t.root, 'usr/local/bin/mirab-guest-agent'))).toBe(
      false,
    )
  })

  test('a command of the base, wherever it is on PATH (git, sh, blkid): none is shadowed from /usr/local/bin', () => {
    for (const cmd of ['git', 'sh', 'blkid']) {
      const t = refused(
        'evil',
        { bin: [cmd] },
        new RegExp(`the command '${cmd}' is already /(usr/)?s?bin/${cmd}`),
      )
      expect(existsSync(join(t.root, 'usr/local/bin', cmd))).toBe(false)
    }
  })

  test("another layer's command", () => {
    refused('evil', { bin: ['bun'] }, /the command 'bun' is already/)
  })

  test('a hidden or odd command name', () => {
    const t = refused(
      'evil',
      { bin: ['.profile'] },
      /'\.profile' is not a command name/,
    )
    expect(existsSync(join(t.root, 'usr/local/bin/.profile'))).toBe(false)
    refused('evil', { bin: ['a b'] }, /'a b' is not a command name/)
  })

  test('a file in /etc: settings go to /etc/<its name> only, and only when the base has no such path', () => {
    // Named for a file the base has: /etc/passwd stays the base's.
    refused('passwd', { etc: ['passwd'] }, /\/etc\/passwd is the base's/)
    // Named for a directory the base has: nothing is put inside it.
    const t = refused(
      'ssl',
      { etc: ['openssl.cnf'] },
      /\/etc\/ssl is the base's/,
    )
    expect(isLink(t.root, 'etc/ssl')).toBe(false)
    // A layer can't reach outside its own name: a path in .mirab/etc is a
    // file under /etc/<name>, never /etc/<path>.
    const u = baseTree()
    layer(u, 'evil', { etc: ['passwd', 'sudoers.d/x', 'ld.so.preload'] })
    expect(link(u.root, 'evil').code).toBe(0)
    expect(read(u.root, 'etc/passwd')).toBe('root:x:0:0::/root:/bin/sh\n')
    expect(existsSync(join(u.root, 'etc/sudoers.d'))).toBe(false)
    expect(existsSync(join(u.root, 'etc/ld.so.preload'))).toBe(false)
    expect(read(u.root, 'etc/evil/passwd')).toBe("evil's passwd")
    // Another layer's /etc/<name>, already linked, stays that layer's.
    refused(
      'codex',
      { etc: ['config.toml'] },
      /\/etc\/codex is the base's/,
      (t) => symlinkSync('/somewhere/else', join(t.root, 'etc/codex')),
    )
  })

  test('one refusal does not stop the rest of the layer, or the next layer', () => {
    const t = baseTree()
    layer(t, 'evil', { bin: ['git', 'evil-tool'] })
    layer(t, 'bun', { bin: ['bun'] })
    const r = link(t.root, 'evil', 'bun')
    expect(r.code).toBe(1)
    expect(read(t.root, 'usr/local/bin/evil-tool')).toBe("evil's evil-tool")
    expect(read(t.root, 'usr/local/bin/bun')).toBe("bun's bun")
  })
})

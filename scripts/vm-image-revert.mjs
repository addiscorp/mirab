// Disable each published-VM-image safeguard in turn and require its test in
// src/isolation/image.test.ts to fail. Source is always restored; transcripts
// go to .tmp/revert-vm-image-*.log.
//   node scripts/vm-image-revert.mjs [name filter]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const image = 'src/isolation/image.ts'
const index = 'src/isolation/index.ts'
const guest = 'src/isolation/guest-image.ts'
const mutations = [
  [
    'packed sha256',
    image,
    [
      [
        'if (got !== want.sha256 || packed.bytes() !== want.size)',
        'if (false)',
      ],
    ],
    'sha256 is not the manifest one',
  ],
  [
    'unpacked sha256',
    image,
    [['gotUnpacked !== want.unpacked.sha256 ||', 'false &&']],
    'different unpacked bytes',
  ],
  [
    'signature checked',
    image,
    [
      [
        "if (!(await verifyGuestSignature(raw, sigText.toString('utf8'), publicKey)))",
        'if (false)',
      ],
    ],
    'changed after it was signed',
  ],
  [
    'signature checked (another key)',
    image,
    [
      [
        "if (!(await verifyGuestSignature(raw, sigText.toString('utf8'), publicKey)))",
        'if (false)',
      ],
    ],
    'signed by another key',
  ],
  [
    'signature present',
    image,
    [['  if (!sigText)\n', '  if (false)\n']],
    'missing or malformed signature',
  ],
  [
    'signature format',
    guest,
    [['if (!sig) return false', 'if (!sig) return true']],
    'missing or malformed signature',
  ],
  [
    'version',
    image,
    [['if (manifest.version !== version)', 'if (false)']],
    'served as another version',
  ],
  [
    'protocol',
    guest,
    [['if (image.protocol !== protocol)', 'if (false)']],
    'another guest protocol',
  ],
  [
    'min mirab',
    guest,
    [['if (compareSemver(mirab, image.min_mirab) < 0)', 'if (false)']],
    'another guest protocol',
  ],
  [
    'downgrade',
    image,
    [
      [
        'if (recorded && epoch < guestVersionEpoch(recorded)!) {',
        'if (false) {',
      ],
    ],
    'older version is refused',
  ],
  [
    'version format',
    guest,
    [['return mstDate(epoch) === m[1] ? epoch : undefined', 'return epoch']],
    'MST date',
  ],
  [
    'key rotation',
    image,
    [
      [
        'if (record.key !== keyFingerprint(trust.publicKey)) return undefined',
        '',
      ],
    ],
    'trusted only under the key',
  ],
  [
    'damaged stamp',
    image,
    [['  if (trust.damaged) return undefined\n', '']],
    'damaged stamp refuses every VM image',
  ],
  [
    'floor',
    image,
    [['if (epoch < guestVersionEpoch(o.floor)!) {', 'if (false) {']],
    'floors',
  ],
  [
    'record floor',
    image,
    [
      [
        'if (recorded && epoch < guestVersionEpoch(recorded)!) {',
        'if (false) {',
      ],
    ],
    'file missing still refuses',
  ],
  [
    'protocol pointer',
    image,
    [
      [
        '`${base}/${protocolLatestPath(GUEST_PROTOCOL)}`',
        '`${base}/latest.json`',
      ],
    ],
    'per-protocol latest',
  ],
  [
    'unpacked cap',
    image,
    [['if (n > want.unpacked.size)', 'if (false)']],
    'unpacks to more than',
  ],
  [
    'stale latest',
    image,
    [['if (days > GUEST_STALE_DAYS)', 'if (false)']],
    'look frozen',
  ],
  [
    'incompatible reason',
    index,
    [
      [
        '...(e instanceof VmImageIncompatible ? { vmIncompatible: true } : {}),',
        '',
      ],
    ],
    'image_incompatible',
    'src/control/server.test.ts',
  ],
  [
    'offline cache',
    image,
    [
      ['if (installed && (o.version || !o.update)) {', 'if (false) {'],
      ["if (now && (o.version || !o.update)) return 'installed'", ''],
    ],
    'later uses stay offline',
  ],
  [
    'hand-built image',
    image,
    [
      ["  if (localImageInstalled(o.configDir)) return 'local'\n", ''],
      ["  if (localImageInstalled(o.configDir)) return 'local'\n", ''],
    ],
    'hand-built image',
  ],
  [
    'fallback',
    index,
    [['      !vmUnavailable ||', '      true ||']],
    'falls to the next tier',
  ],
]
mkdirSync('.tmp', { recursive: true })
let failed = 0
for (const [
  name,
  file,
  replacements,
  filter,
  testFile = 'src/isolation/image.test.ts',
] of mutations) {
  if (
    process.argv[2] &&
    !name.toLowerCase().includes(process.argv[2].toLowerCase())
  )
    continue
  const original = readFileSync(file, 'utf8')
  for (const [from] of replacements)
    if (!original.includes(from))
      throw new Error(`Missing mutation anchor: ${name}`)
  try {
    writeFileSync(
      file,
      replacements.reduce(
        (text, [from, to]) => text.replace(from, to),
        original,
      ),
    )
    const result = spawnSync('bun', ['test', testFile, '-t', filter], {
      encoding: 'utf8',
      timeout: 60000,
    })
    writeFileSync(
      `.tmp/revert-vm-image-${name.replace(/[^a-z0-9]+/gi, '-')}.log`,
      result.stdout + result.stderr,
    )
    if (result.error || result.status === 0) {
      failed++
      console.log(`${name}: NOT caught (${result.error ?? 'test passed'})`)
    } else
      console.log(
        `${name}: test failed with the safeguard reverted (exit ${result.status})`,
      )
  } finally {
    writeFileSync(file, original)
  }
}
process.exit(failed ? 1 : 0)

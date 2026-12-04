// Disable each published-VM-image safeguard in turn and require its test
// (src/isolation/image.test.ts unless the mutation names another file) to
// fail: the signed manifest and its checks (both post-quantum signatures,
// LMS and ML-DSA-87, each required, checked before any field is read; the
// LMS verifier against the official vectors), and the layers (APS 29 §1-2):
// only what changed is downloaded, a file in the store is never fetched
// again, every layer is verified, `programs` fetches a subset, a version
// switch never touches the files a running VM uses, a layer is attached and
// kept or rebuilt by its inputs. Source is always restored; transcripts go
// to .tmp/revert-vm-image-*.log.
//   node scripts/vm-image-revert.mjs [name filter]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const image = 'src/isolation/image.ts'
const index = 'src/isolation/index.ts'
const guest = 'src/isolation/guest-image.ts'
const session = 'src/isolation/session.ts'
const vz = 'src/isolation/vz.ts'
const server = 'src/control/server.ts'
const release = 'scripts/vm-release.ts'
const components = 'scripts/guest-components.ts'
const layersTest = 'src/isolation/image-layers.test.ts'
const releaseTest = 'scripts/vm-release.test.ts'
const twoMirabs = 'src/isolation/image-two-mirabs.test.ts'
const layersSh = 'guest-agent/layers.sh'
const layersShTest = 'scripts/guest-layers-sh.test.ts'
const present =
  'const missing = targets.filter((t) => !present(dir, refOf(t.entry)))'
const lms = 'src/isolation/lms.ts'
const lmsTest = 'src/isolation/lms.test.ts'
const guestYml = '.github/workflows/guest.yml'
const ledgerTest = 'scripts/guest-ledger.test.ts'
/** The one check in image.ts: both signatures, before the manifest is read. */
const signature =
  'const refused = verifyGuestSignatures(raw, signatures, publicKeys)\n  if (refused)'
const noSignatureCheck =
  'const refused = verifyGuestSignatures(raw, signatures, publicKeys)\n  if (false)'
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
    'signatures checked',
    image,
    [[signature, noSignatureCheck]],
    'changed after it was signed',
  ],
  [
    'signatures checked before any field is read',
    image,
    [[signature, noSignatureCheck]],
    'checked before any field is read',
  ],
  [
    'the LMS signature is required',
    guest,
    [['if (verifyLms(k.lms, bytes, lmsSig) === undefined)', 'if (false)']],
    'either signature missing',
  ],
  [
    'the ML-DSA-87 signature is required',
    guest,
    [
      [
        'mlSig.length === MLDSA87_SIGNATURE_LENGTH &&\n      ml_dsa87.verify(mlSig, bytes, k.mldsa87)',
        'true',
      ],
    ],
    'either signature missing',
  ],
  [
    'a missing LMS signature file',
    guest,
    [['  if (lmsText === undefined)\n', '  if (false)\n']],
    'either signature missing',
  ],
  [
    'a missing ML-DSA-87 signature file',
    guest,
    [['  if (mlText === undefined)\n', '  if (false)\n']],
    'either signature missing',
  ],
  [
    'an ML-DSA-87 key of another length',
    guest,
    [
      [
        'if (mldsa87.length !== MLDSA87_PUBLIC_KEY_LENGTH) return undefined',
        '',
      ],
    ],
    'keys of other sets or lengths are no keys',
  ],
  [
    'LMS: the checksum',
    lms,
    [['u16((sum << p.ls) & 0xffff)', 'u16(0)']],
    'official vectors',
    lmsTest,
  ],
  [
    'LMS: left and right in the path',
    lms,
    [['node % 2 === 1', 'node % 2 === 0']],
    'official vectors',
    lmsTest,
  ],
  [
    "LMS: the signature's LM-OTS type",
    lms,
    [['  if (sig.readUInt32BE(4) !== p.otsType)\n', '  if (false)\n']],
    "the LM-OTS type must be the key's",
    lmsTest,
  ],
  [
    "LMS: the signature's trailing LMS type",
    lms,
    [
      [
        '  if (sig.readUInt32BE(4 + otsSignatureLength(p)) !== p.lmsType)\n',
        '  if (false)\n',
      ],
    ],
    'the trailing LMS type',
    lmsTest,
  ],
  [
    'LMS: q inside the tree',
    lms,
    [['  if (sig.readUInt32BE(0) >= 2 ** p.h)\n', '  if (false)\n']],
    'q outside the tree',
    lmsTest,
  ],
  [
    "LMS: the public key's length",
    lms,
    [['  if (pub.length !== lmsPublicKeyLength(p))\n', '  if (false)\n']],
    'a public key of the wrong length',
    lmsTest,
  ],
  [
    'LMS: SHA-256/192 is the first 24 bytes',
    lms,
    [
      [
        'return h.digest().subarray(0, n)',
        'return h.digest().subarray(32 - n)',
      ],
    ],
    'official vectors',
    lmsTest,
  ],
  [
    'version',
    image,
    [['if (header.version !== version)', 'if (false)']],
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
        'if (record.key !== guestKeysId(trust.publicKeys)) return undefined',
        '',
      ],
    ],
    'trusted only under the keys it verified with',
  ],
  [
    'stamped keys',
    image,
    [['    (parsed.guest_keys.lms !== keys.lms ||', '    (false &&']],
    'a damaged stamp fails closed',
  ],
  [
    'an Ed25519 stamp',
    image,
    [['  if (parsed.guest_key !== undefined)\n', '  if (false)\n']],
    'a damaged stamp fails closed',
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
      ['if (installed && !o.update) {', 'if (false) {'],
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
  [
    'sparse install',
    image,
    [['if (allZero(chunk)) return done()', 'if (false) return done()']],
    'mostly zeros',
  ],
  [
    "latest moves on from another protocol's manifest",
    release,
    [
      [
        'const was = publishedManifest(JSON.parse(',
        'const was = guestManifestSchema.parse(JSON.parse(',
      ],
    ],
    'the first layered publish',
  ],
  [
    'a manifest is read by its own protocol',
    guest,
    [
      [
        '  if (protocol === 2) return legacyGuestManifestSchema.parse(raw)\n',
        '',
      ],
    ],
    'the first layered publish',
  ],
  // The layers.
  [
    'per-layer download',
    image,
    [[present, 'const missing = targets']],
    'downloads only that layer',
    layersTest,
  ],
  [
    'a stored layer is not refetched',
    image,
    [[present, 'const missing = targets']],
    'never fetched again',
    layersTest,
  ],
  [
    'layer sha256',
    image,
    [
      [
        'if (got !== want.sha256 || packed.bytes() !== want.size)',
        'if (false)',
      ],
      ['gotUnpacked !== want.unpacked.sha256 ||', 'false &&'],
    ],
    'a layer whose bytes are not the manifest ones',
    layersTest,
  ],
  [
    'layer signature',
    image,
    [[signature, 'if (false)']],
    'a layer entry changed after the manifest was signed',
    layersTest,
  ],
  [
    'layer address',
    guest,
    [["if (e.file.split('/')[1] !== e.sha256)", 'if (false)']],
    'not under its own sha256',
    layersTest,
  ],
  [
    'layer requires',
    guest,
    [['if (!names.has(r) || r === l.name)', 'if (false)']],
    'not under its own sha256',
    layersTest,
  ],
  [
    'programs subset',
    image,
    [
      [
        "if (need === 'all' || need === undefined || before?.layout === 1)",
        'if (true)',
      ],
    ],
    'prepare for codex alone',
    layersTest,
  ],
  [
    'programs subset (image_info)',
    image,
    [["const need: Need = o.programs ?? 'all'", "const need: Need = 'all'"]],
    'prepare for codex alone',
    layersTest,
  ],
  [
    'programs subset (control)',
    server,
    [[/update: true,\n\s+programs,/, 'update: true,']],
    'take `programs`',
    'src/control/server.test.ts',
  ],
  [
    'layer closure',
    guest,
    [['    l.requires.forEach(add)\n', '']],
    'layerClosure',
    layersTest,
  ],
  [
    'installed layers move with an update',
    image,
    [['...(before?.layers ?? [])', '...([] as LayerRef[])']],
    'prepare for codex alone',
    layersTest,
  ],
  [
    'a VM start adds a layer to the installed version',
    image,
    [
      [
        'o.version ?? (base && base.layout === 2 ? base.version : undefined)',
        'o.version',
      ],
    ],
    'prepare for codex alone',
    layersTest,
  ],
  [
    'a missing layer is noticed',
    image,
    [
      [
        '  return intact && layersCover(dir, record, need) ? record : undefined',
        '  return intact ? record : undefined',
      ],
    ],
    'prepare for codex alone',
    layersTest,
  ],
  [
    'version switch keeps the previous files',
    image,
    [['    ...record.previous,\n', '']],
    'a VM starts on the old one',
    layersTest,
  ],
  [
    'adding a layer keeps the generation before',
    image,
    [
      [
        '          : same\n            ? was.previous\n            : [',
        '          : [',
      ],
    ],
    'a VM starts on the old one',
    layersTest,
  ],
  [
    'store files are content-addressed',
    image,
    [
      [
        'path: `${STORE}/${e.unpacked.sha256}/${storeName(e)}`',
        'path: `${STORE}/${"0".repeat(64)}/${storeName(e)}`',
      ],
    ],
    'a VM starts on the old one',
    layersTest,
  ],
  [
    'a VM start does not wait for an update',
    image,
    [['if (installed && !o.update) {', 'if (false) {']],
    'a VM starts on the old one',
    layersTest,
  ],
  [
    'old files go with the install after next',
    image,
    [
      [
        '...stored.filter((path) => !keep.has(path)),',
        '...stored.filter(() => false),',
      ],
    ],
    'a VM starts on the old one',
    layersTest,
  ],
  [
    'legacy image still boots',
    image,
    [
      [
        'record.layout === 1 ? LEGACY_GUEST_PROTOCOL : GUEST_PROTOCOL,',
        'GUEST_PROTOCOL,',
      ],
    ],
    'keeps booting',
    layersTest,
  ],
  [
    'legacy handshake',
    session,
    [['hello.protocol === LEGACY_GUEST_PROTOCOL', 'false']],
    'keeps booting',
    layersTest,
  ],
  [
    'layers attached by default',
    index,
    [
      [
        '(rootfs === image.rootfs ? image.layers : layersOfRootfs(rootfs))',
        'undefined',
      ],
    ],
    'the first install fetches',
    layersTest,
  ],
  [
    "no layers for an owner's own image",
    image,
    [
      [
        "if (basename(vm) !== 'vm' || !readRecord(dirname(vm))) continue",
        "if (basename(vm) !== 'vm') continue",
      ],
    ],
    'another config dir',
    layersTest,
  ],
  [
    "mirab's flat names mean the installed image",
    image,
    [['return role ? image[role] : path', 'return path']],
    'flat names mean',
    layersTest,
  ],
  [
    'layers go with the rootfs, from any config dir',
    image,
    [
      [
        'if (image.rootfs === p) return image.layers',
        'if (false) return image.layers',
      ],
    ],
    'another config dir',
    layersTest,
  ],
  [
    'the layered record is its own file',
    image,
    [["const RECORD = 'guest.json'", "const RECORD = 'image.json'"]],
    'still starts VMs',
    twoMirabs,
  ],
  [
    "an old mirab's newer image is not removed",
    image,
    [['sha(legacyRecord) === was.legacy,', 'true,']],
    'still starts VMs',
    twoMirabs,
  ],
  [
    'the replaced image goes whole, record with files',
    image,
    [
      [
        '...(legacy ? [LEGACY_RECORD, ...Object.values(FLAT)] : []),',
        '...(legacy ? Object.values(FLAT) : []),',
      ],
    ],
    'goes with the next version',
    twoMirabs,
  ],
  [
    'the replaced image is removed at the next version',
    image,
    [['      !!was?.legacy &&\n', '      false &&\n']],
    'goes with the next version',
    twoMirabs,
  ],
  [
    'a layer cannot shadow a command',
    layersSh,
    [['      if [ -n "$taken" ]; then', '      if false; then']],
    'a command of the base',
    layersShTest,
  ],
  [
    "a layer cannot take another layer's command",
    layersSh,
    [['      if [ -n "$taken" ]; then', '      if false; then']],
    "another layer's command",
    layersShTest,
  ],
  [
    'a layer cannot supply the guest agent',
    layersSh,
    [['        mirab-guest-agent)', '        mirab-guest-agent-never)']],
    'the guest agent init',
    layersShTest,
  ],
  [
    'a layer cannot take a path in /etc',
    layersSh,
    [['    elif [ -e "$t" ] || [ -L "$t" ]; then', '    elif false; then']],
    'a file in /etc',
    layersShTest,
  ],
  [
    'hidden command names',
    layersSh,
    [['        .* | *[!A-Za-z0-9._-]*)', '        *[!A-Za-z0-9._/ -]*)']],
    'hidden or odd',
    layersShTest,
  ],
  [
    'prepare verifies the store',
    image,
    [
      [
        'const damaged = o.update ? await verifyStore(o.configDir, o.log) : []',
        'const damaged: string[] = []',
      ],
    ],
    'store files are read-only',
    layersTest,
  ],
  [
    'store files are read-only',
    image,
    [
      [
        "t.name === 'vz' || t.name === 'agent' ? 0o555 : 0o444",
        "t.name === 'vz' || t.name === 'agent' ? 0o755 : 0o644",
      ],
    ],
    'store files are read-only',
    layersTest,
  ],
  [
    'a version never changes',
    image,
    [['if (same && was.manifest !== manifestSha)', 'if (false)']],
    'published manifest is now another',
    layersTest,
  ],
  [
    'manifest file names',
    guest,
    [['[A-Za-z0-9_][A-Za-z0-9._-]*$/),', '[A-Za-z0-9._-]+$/),']],
    'plain name',
    layersTest,
  ],
  [
    'refreshVm follows the installed image',
    index,
    [
      [
        '      ? image.layers\n      : vm.layers',
        '      ? vm.layers\n      : vm.layers',
      ],
    ],
    'outlives updates',
    layersTest,
  ],
  [
    'a config is one version, whole',
    index,
    [
      [
        '(rootfs === image.rootfs ? image.layers : layersOfRootfs(rootfs))',
        'layersOfRootfs(rootfs)',
      ],
    ],
    'read just before an install',
    layersTest,
  ],
  [
    'flat names use the record already read',
    index,
    [
      [
        'rootfs = installedVmPath(configDir, vm.rootfs, image)',
        'rootfs = installedVmPath(configDir, vm.rootfs)',
      ],
    ],
    'read just before an install',
    layersTest,
  ],
  [
    'a replaced store rootfs is refused',
    index,
    [['if (!layers && storePath(rootfs))', 'if (false)']],
    'read just before an install',
    layersTest,
  ],
  [
    'refreshVm follows the installed base',
    index,
    [
      [
        '    ...(vm.rootfs && mine(vm.rootfs) ? { rootfs: image.rootfs } : {}),\n',
        '',
      ],
    ],
    'outlives updates',
    layersTest,
  ],
  [
    'runner serve reads the image per job',
    'src/runner/serve.ts',
    [
      [
        'deps.image(def, recipe, refreshVm(o.configDir, o.vm))',
        'deps.image(def, recipe, o.vm)',
      ],
    ],
    'as it is installed now',
    'src/runner/serve.test.ts',
  ],
  [
    'runner serve refreshes per VM',
    'src/runner/serve.ts',
    [['...refreshVm(o.configDir, o.vm),', '...o.vm,']],
    'as it is installed now',
    'src/runner/serve.test.ts',
  ],
  [
    'packing tools are pinned',
    'scripts/build-vm-guest.sh',
    [
      [
        "alpine_squashfs='squashfs-tools=4.7.5-r0'",
        "alpine_squashfs='squashfs-tools'",
      ],
    ],
    'marks the commands',
    releaseTest,
  ],
  [
    "a layer's key covers the packing tools",
    release,
    [["            recipe(script, 'pack'),\n", '']],
    'the base, the kernel and Bun',
    releaseTest,
  ],
  [
    'Apple silicon boots before latest moves',
    '.github/workflows/guest.yml',
    [['needs: [publish, boot, boot-arm64]', 'needs: [publish, boot]']],
    'the pointers move only after',
    'scripts/guest-workflow.test.ts',
  ],
  [
    'vz attaches each layer',
    vz,
    [["    ...(o.disks ?? []).flatMap((d) => ['--disk', d]),\n", '']],
    'one more disk',
    'src/isolation/vm-options.test.ts',
  ],
  [
    'a layer is rebuilt when its inputs change',
    release,
    [
      [
        'return was && was.inputs === keys.layers[name] ? [[name, was]] : []',
        'return was ? [[name, was]] : []',
      ],
    ],
    'a new Codex',
    releaseTest,
  ],
  [
    'an unchanged layer is kept',
    release,
    [
      [
        'return was && was.inputs === keys.layers[name] ? [[name, was]] : []',
        'return []',
      ],
    ],
    'the same inputs',
    releaseTest,
  ],
  [
    "a layer's key covers its lockfile",
    release,
    [['                  read(`${tool.install.dir}/bun.lock`),\n', '']],
    'new lockfile',
    releaseTest,
  ],
  [
    "the base's key covers init",
    release,
    [["      read('guest-agent/init-mirab.sh'),\n", '']],
    'the base, the kernel and Bun',
    releaseTest,
  ],
  [
    "a layer's key covers Bun",
    release,
    [['            JSON.stringify(args.layers),\n', '']],
    'the base, the kernel and Bun',
    releaseTest,
  ],
  [
    'the previous manifest is verified',
    release,
    [
      [
        "  if (refused) throw new Error(`mirab-guest ${version}'s manifest: ${refused}`)",
        "  if (false) throw new Error(`mirab-guest ${version}'s manifest: ${refused}`)",
      ],
    ],
    'names the same files',
    releaseTest,
  ],
  [
    'a manifest of protocol 4 or later must verify to move latest',
    release,
    [
      [
        'if (protocol === undefined || protocol >= FIRST_PQ_GUEST_PROTOCOL)',
        'if (protocol === undefined)',
      ],
    ],
    'the first post-quantum publish',
  ],
  [
    'the ledger is kept per LMS key',
    guestYml,
    [
      ['ledger="$base/released/$LMS_KEY"', 'ledger="$base/released"'],
      ['"$base/signed-$LMS_KEY.json"', '"$base/signed.json"'],
    ],
    'every leaf this key released',
    ledgerTest,
  ],
  [
    'a lost ledger stops the signer',
    guestYml,
    [
      [
        '              if [ -z "$signed" ]; then',
        '              if false; then',
      ],
    ],
    'a lost ledger, stop',
    ledgerTest,
  ],
  [
    'the record pointer never moves down',
    guestYml,
    [['          if [ "$was" -gt "$LEAF" ]; then', '          if false; then']],
    'never moves to a lower leaf',
    ledgerTest,
  ],
  [
    'the record retries its uploads',
    guestYml,
    [
      [
        '            for i in 1 2 3; do\n              aws s3 cp "$@"',
        '            for i in 1; do\n              aws s3 cp "$@"',
      ],
    ],
    'tried again',
    ledgerTest,
  ],
  [
    'the record runs whenever a signature exists',
    guestYml,
    [["needs.sign.outputs.leaf != ''", "needs.sign.result == 'success'"]],
    'produced a signature',
    ledgerTest,
  ],
  [
    'the envelope checks the LMS key first',
    guestYml,
    [
      [
        '          [[ "$LMS_KEY" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::LMS key \'$LMS_KEY\' is not a sha256"; exit 1; }\n',
        '',
      ],
    ],
    'a key that is not 64 hex',
    ledgerTest,
  ],
  [
    "the envelope checks each pointer's version",
    guestYml,
    [
      [
        '            [[ "$v" =~ ^v[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{10}$ ]] || { echo "::error::$2 names \'$v\', not a mirab-guest version" >&2; exit 1; }\n',
        '',
      ],
    ],
    'not a mirab-guest version stops',
    ledgerTest,
  ],
  [
    "the manifest job's LMS key fails the step when Bun fails",
    guestYml,
    [
      [
        '          lms_key="$("$BUN" -e "import { GUEST_PUBLIC_KEYS, guestKeyFingerprints } from \'./src/isolation/guest-image\'; console.log(guestKeyFingerprints(GUEST_PUBLIC_KEYS).lms)")"\n          [[ "$lms_key" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::no LMS key fingerprint from mirab\'s source: \'$lms_key\'"; exit 1; }\n          echo "lms_key=${lms_key}" >> "$GITHUB_OUTPUT"',
        '          echo "lms_key=$("$BUN" -e "import { GUEST_PUBLIC_KEYS, guestKeyFingerprints } from \'./src/isolation/guest-image\'; console.log(guestKeyFingerprints(GUEST_PUBLIC_KEYS).lms)")" >> "$GITHUB_OUTPUT"',
      ],
    ],
    "the manifest job's LMS key",
    ledgerTest,
  ],
  [
    'Bun and the tools are layers',
    components,
    [['  checkLayers(parsed)\n', '']],
    'is a layer',
    'scripts/guest-components.test.ts',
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
    if (
      from instanceof RegExp ? !from.test(original) : !original.includes(from)
    )
      throw new Error(`Missing mutation anchor: ${name}: ${from}`)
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

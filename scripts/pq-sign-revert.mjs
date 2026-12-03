// Disable each of pq-sign's LMS state safeguards in turn (tools/pq-sign) and
// require its test (tools/pq-sign/tests/cli.rs) to fail: the leaf recorded
// durably before any signature exists, rewind detection from what was
// published (each published signature verified first), one signer at a
// time, exhaustion, a missing or foreign state refused, private keys
// readable by their owner only, keys never overwritten. Source is always
// restored; transcripts go to .tmp/revert-pq-sign-*.log.
//   node scripts/pq-sign-revert.mjs [name filter]
// Uses cargo as configured (CARGO_TARGET_DIR is passed through).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const main = 'tools/pq-sign/src/main.rs'
const save = `    // 6. The leaf is spent, durably, before any signature exists.
    state::save(
        &a.state,
        &state::State {
            key: st.key.clone(),
            next: q + 1,
        },
    )?;
`
const mutations = [
  [
    'the leaf is recorded before the signatures are written',
    main,
    [
      [save, ''],
      [
        '    let left = total - q - 1;\n',
        `${save.replace('// 6.', '// (moved)')}    let left = total - q - 1;\n`,
      ],
    ],
    'the_leaf_is_recorded_before_any_signature_is_written',
  ],
  [
    'rewind detection',
    main,
    [['        if u64::from(q) >= st.next {', '        if false {']],
    'a_rolled_back_state_is_detected_from_what_was_published',
  ],
  [
    'a published signature is verified before its leaf is believed',
    main,
    [
      [
        'lms::verify(&keys.lms_pub, &body, &read_sig(&sp)?)',
        'Ok::<u32, String>(u32::from_be_bytes(read_sig(&sp)?[..4].try_into().unwrap()))',
      ],
    ],
    'a_published_signature_must_verify_and_a_fresh_key_needs_none',
  ],
  [
    'one signer at a time',
    main,
    [['    let _lock = state::lock(&a.state)?;\n', '']],
    'one_signer_at_a_time',
  ],
  [
    'exhaustion',
    main,
    [['    if st.next >= total {', '    if false {']],
    'an_exhausted_key_says_so',
  ],
  [
    'a missing state is never started again at 0',
    main,
    [
      [
        '    let st = state::read(&a.state)?;',
        '    let st = state::read(&a.state).unwrap_or(state::State { key: sha256_hex(&keys.lms_pub), next: 0 });',
      ],
    ],
    'a_missing_state_is_refused_never_started_again',
  ],
  [
    'the state is this key’s',
    main,
    [['    if st.key != fp {', '    if false {']],
    'a_damaged_or_foreign_state_is_refused',
  ],
  [
    'private keys are owner-only',
    main,
    [['    if mode & 0o077 != 0 {', '    if false {']],
    'a_private_key_others_can_read_is_refused',
  ],
  [
    'keygen never overwrites',
    main,
    [['        if fs::symlink_metadata(&p).is_ok() {', '        if false {']],
    'keygen_writes_owner_only_keys_and_prints_only_public_keys',
  ],
]

mkdirSync('.tmp', { recursive: true })
let failed = 0
for (const [name, file, replacements, filter] of mutations) {
  if (
    process.argv[2] &&
    !name.toLowerCase().includes(process.argv[2].toLowerCase())
  )
    continue
  const original = readFileSync(file, 'utf8')
  for (const [from] of replacements)
    if (!original.includes(from))
      throw new Error(`Missing mutation anchor: ${name}: ${from}`)
  try {
    writeFileSync(
      file,
      replacements.reduce(
        (text, [from, to]) => text.replace(from, to),
        original,
      ),
    )
    const result = spawnSync(
      'cargo',
      ['test', '--locked', '--release', '--test', 'cli', filter],
      { cwd: 'tools/pq-sign', encoding: 'utf8', timeout: 600000 },
    )
    writeFileSync(
      `.tmp/revert-pq-sign-${name.replace(/[^a-z0-9]+/gi, '-')}.log`,
      result.stdout + result.stderr,
    )
    // It must compile and fail its test, not fail to build.
    const ran = /test result: FAILED/.test(result.stdout)
    if (result.error || result.status === 0 || !ran) {
      failed++
      console.log(
        `${name}: NOT caught (${result.error ?? (result.status === 0 ? 'test passed' : 'did not build')})`,
      )
    } else
      console.log(
        `${name}: test failed with the safeguard reverted (exit ${result.status})`,
      )
  } finally {
    writeFileSync(file, original)
  }
}
process.exit(failed ? 1 : 0)

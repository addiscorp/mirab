// Disable each of pq-sign's LMS state safeguards in turn (tools/pq-sign) and
// require its test (tools/pq-sign/tests/cli.rs) to fail: the leaf recorded
// durably before any signature exists, rewind detection from what was
// published (each published signature verified first), one signer at a
// time, exhaustion, a missing or foreign state refused, "none published"
// only before the first signature, `sign` taking no argument, private keys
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
const printed = `    println!(
        "{{\\"lms\\":\\"{}\\",\\"mldsa87\\":\\"{}\\",\\"leaf\\":{},\\"lms_key\\":\\"{}\\"}}",
        B64.encode(&s.lms),
        B64.encode(&s.mldsa87),
        s.q,
        s.lms_key
    );
`
const mutations = [
  [
    'the leaf is recorded before the signatures are released',
    main,
    [
      [save, ''],
      [
        printed,
        `${printed}    state::save(&a.state, &state::State { key: sha256_hex(&public_keys(&a.key_dir)?.lms_pub), next: s.q + 1 })?;\n`,
      ],
    ],
    'the_leaf_is_recorded_before_any_signature_is_released',
  ],
  [
    'rewind detection',
    main,
    [
      [
        '                if u64::from(q) >= st.next {',
        '                if false {',
      ],
    ],
    'a_rolled_back_state_is_caught_from_the_published_leaf_on_stdin',
  ],
  [
    'rewind detection (a released leaf, recorded)',
    main,
    [
      [
        '                if u64::from(q) >= st.next {',
        '                if false {',
      ],
    ],
    'a_leaf_released_but_never_published_is_caught_by_its_record',
  ],
  [
    'a published signature is verified before its leaf is believed',
    main,
    [
      [
        'lms::verify(&keys.lms_pub, body, sig)',
        'Ok::<u32, String>(u32::from_be_bytes(sig[..4].try_into().unwrap()))',
      ],
    ],
    'a_published_signature_must_verify',
  ],
  [
    'none-published only before the first signature',
    main,
    [
      [
        '        Published::Nothing if st.next > 0 => {',
        '        Published::Nothing if false => {',
      ],
    ],
    'none_published_is_refused_once_the_key_has_signed',
  ],
  [
    'sign takes no argument',
    main,
    [
      [
        'if matches!(cmd, "sign" | "status" | "version" | "--version") && !argv.is_empty() {',
        'if false {',
      ],
    ],
    'sign_takes_no_argument_at_all',
  ],
  [
    'stdin over the limit is refused',
    main,
    [
      ['        .take(STDIN_LIMIT + 1)', '        .take(STDIN_LIMIT)'],
      ['    if raw.len() as u64 > STDIN_LIMIT {', '    if false {'],
    ],
    'stdin_over_the_limit_is_refused_not_cut_short',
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
      [
        'test',
        '--locked',
        '--release',
        '--features',
        'test-root',
        '--test',
        'cli',
        filter,
      ],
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

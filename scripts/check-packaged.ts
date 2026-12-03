// A packaged mirab reads its own stamp: release.yml's smoke job runs this
// with the archive's Bun, against the archive's lib/, and image.test.ts runs
// it against a packaged layout it lays out, so a refactor that stops mirab
// reading lib/release.json fails a test and a release, not only a review.
//
//   <root>/libexec/bun scripts/check-packaged.ts <root>/lib <release> [--vz]
//
// It imports <lib>/src/isolation/image.ts (the shipped code, not this
// checkout's) and checks that it is the release it was packaged as, that its
// stamp names the mirab-guest keys its source holds and is not damaged, and
// with --vz (a Mac) that it uses the mirab-vz shipped next to it.
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export async function checkPackaged(
  lib: string,
  release: string,
  vz: boolean,
): Promise<string[]> {
  const image = await import(join(resolve(lib), 'src', 'isolation', 'image.ts'))
  const problems: string[] = []
  if (image.MIRAB_RELEASE !== release)
    problems.push(`MIRAB_RELEASE is ${image.MIRAB_RELEASE}, not ${release}`)
  if (image.VM_STAMP_DAMAGED)
    problems.push(`its stamp is damaged: ${image.VM_STAMP_DAMAGED}`)
  const guest = await import(
    join(resolve(lib), 'src', 'isolation', 'guest-image.ts')
  )
  const keys = guest.guestKeyFingerprints(guest.GUEST_PUBLIC_KEYS)
  const stamped = image.GUEST_KEYS_STAMPED
  if (stamped?.lms !== keys.lms || stamped?.mldsa87 !== keys.mldsa87)
    problems.push(
      `its stamp names guest keys ${JSON.stringify(stamped ?? null)}, not its source's ${JSON.stringify(keys)}`,
    )
  if (vz) {
    const want = realpathSync(join(resolve(lib), '..', 'libexec', 'mirab-vz'))
    const got = image.bundledVz()
    if (!got || realpathSync(got) !== want)
      problems.push(`it does not use its own mirab-vz (${want}): ${got}`)
  }
  return problems
}

if (import.meta.main) {
  const [lib, release, ...rest] = process.argv.slice(2)
  if (!lib || !release) {
    console.error('usage: check-packaged.ts <lib dir> <release> [--vz]')
    process.exit(2)
  }
  const problems = await checkPackaged(lib, release, rest.includes('--vz'))
  for (const p of problems) console.error(`check-packaged: ${p}`)
  if (problems.length) process.exit(1)
  console.log(
    `${lib}: mirab ${release} stamps its mirab-guest keys${rest.includes('--vz') ? ' and uses its own mirab-vz' : ''}`,
  )
}

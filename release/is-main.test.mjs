import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from 'node:process'

// Без аргументів і секретів кожен CLI мусить впасти, а не мовчки завершитися успіхом.
test.each(['ios-app-store-auth.mjs', 'prepare-mobile.mjs', 'release-ios-version.mjs', 'reserve-build-number.mjs'])(
  '%s виконується й за шляхом через symlink',
  script => {
    const dir = mkdtempSync(join(tmpdir(), 'is-main-'))
    try {
      symlinkSync(import.meta.dirname, join(dir, 'link'))
      const result = spawnSync('node', [join(dir, 'link', script)], {
        cwd: dir,
        env: { PATH: env.PATH, MOBILE_CONFIG: env.MOBILE_CONFIG },
        encoding: 'utf8'
      })
      expect(result.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

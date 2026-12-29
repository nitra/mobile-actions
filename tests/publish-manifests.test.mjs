import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from 'node:process'

const script = join(import.meta.dirname, '../publish-manifests/publish.sh')

/** Запускає publish.sh із заглушками kubectl, flux і sha256sum. */
function publish(restart) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-'))
  const stubs = {
    kubectl: 'echo "kind: Deployment"',
    sha256sum: 'echo "0123456789abcdef0123456789  $1"',
    flux: 'printf "%s\\n" "$@" > "$LOG"; for a in "$@"; do case "$a" in --path=*) cat "${a#--path=}/kustomization.yaml" >> "$LOG";; esac; done'
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  const log = join(dir, 'log')
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${env.PATH}`, LOG: log, OVERLAY: 'k8s', ARTIFACT: 'manifests-app', VERSION: '2026.101.0',
      REGISTRY: 'example.test/project/repo/', RESTART: restart, RESTART_ANNOTATION: 'example.test/sha',
      GITHUB_SERVER_URL: 'https://git.example.test', GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'dev', GITHUB_SHA: 'abc'
    }
  })
  const output = result.status === 0 ? readFileSync(log, 'utf8') : result.stderr
  rmSync(dir, { recursive: true, force: true })
  return { status: result.status, output }
}

test('публікує artifact у заданий registry', () => {
  const { status, output } = publish('')
  expect(status).toBe(0)
  expect(output).toContain('oci://example.test/project/repo/manifests-app:2026.101.0')
  expect(output).toContain('--revision=dev@sha1:abc')
  expect(output).not.toContain('patches:')
})

test('додає анотацію з хешем для перезапуску Deployment', () => {
  const { status, output } = publish('api')
  expect(status).toBe(0)
  expect(output).toContain('name: api')
  expect(output).toContain("example.test/sha: '0123456789abcdef'")
})

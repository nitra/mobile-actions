import { spawnSync } from 'node:child_process'

/** Run a tool and throw unless it exits 0; output is captured unless `inherit` is set. */
export function exec(command, args, { inherit = false, ...options } = {}) {
  const result = spawnSync(command, args, { maxBuffer: 256 * 1024 * 1024, stdio: inherit ? 'inherit' : 'pipe', ...options })
  if (result.error || result.status !== 0) throw new Error(`${command} failed`)
  return { stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) }
}

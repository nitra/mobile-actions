const fs = require('node:fs')
const { argv, env } = require('node:process')

const token = env.CAPAWESOME_NPM_TOKEN
if (!token) throw new Error('CAPAWESOME_NPM_TOKEN is required for Capawesome packages')
const [source = 'bunfig.toml', target = source] = argv.slice(2)
const lines = fs.readFileSync(source, 'utf8').split('\n')
const index = lines.findIndex(line => line.trimStart().startsWith('"@capawesome-team"'))
const value = /"[^"]*"/
const [head, tail] = index === -1 ? [] : lines[index].split('token', 2)
if (tail === undefined || !value.test(tail)) throw new Error('Capawesome registry configuration not found')
lines[index] = `${head}token${tail.replace(value, () => JSON.stringify(token))}`
fs.writeFileSync(target, lines.join('\n'), { mode: 0o600 })

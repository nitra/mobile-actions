import { realpathSync } from 'node:fs'
import { argv } from 'node:process'
import { fileURLToPath } from 'node:url'

/**
 * Чи запущено модуль напряму. Шляхи порівнюються після розкриття symlink:
 * інакше скрипт за symlink-шляхом мовчки нічого не робить і виходить з кодом 0.
 * @param {string} moduleUrl `import.meta.url` модуля.
 * @returns {boolean} true, якщо модуль є точкою входу.
 */
export function isMain(moduleUrl) {
  return Boolean(argv[1]) && realpathSync(argv[1]) === realpathSync(fileURLToPath(moduleUrl))
}

# nitra/mobile-actions

Релізи Capacitor-застосунків у Google Play та App Store для GitHub Actions і
сумісних раннерів Forgejo: збірка з підписом, перевірка артефакту, резервування
номера збірки, блокування релізу в Cloud Storage, відновлення після збою.

## Підключення

У репозиторії застосунку лежить `.forgejo/mobile.json` — приклад із усіма
полями: [tests/mobile.example.json](tests/mobile.example.json).

```yaml
- uses: https://github.com/nitra/mobile-actions/setup@<повний SHA коміту>
- run: python3 "$MOBILE_RELEASE/build-ios-signed.py"
```

Посилайтеся лише на повний SHA коміту: ці скрипти отримують ключі підпису та
токени магазинів.

## Спільні CI-кроки (Forgejo)

| Action | Призначення |
| --- | --- |
| `setup-bun-deps` | Node, Bun, `bun install --frozen-lockfile`; з `CAPAWESOME_NPM_TOKEN` — приватний registry |
| `setup-manifest-registry` | вхід в Artifact Registry через WIF, змінна `VERSION` |
| `publish-manifests` | `kubectl kustomize` overlay → `flux push artifact` |

Значення проєкту (сервісний акаунт, registry) передаються входами з репозиторію
застосунку.

## Вимоги

- Python 3.14, Bun або Node, JDK 21; для iOS — macOS з Xcode.
- Середовища застосунку називаються `dev` та `ua`; `ua` публікується у production.
- Ключі, паролі й токени передаються змінними середовища з секретів репозиторію
  застосунку. У цьому репозиторії їх немає і не повинно бути.

## Тести

```sh
export MOBILE_CONFIG="$PWD/tests/mobile.example.json"
python3 -m unittest discover -s release -p '*_test.py'
bun test ./release/*.test.mjs ./tests/*.test.mjs
```

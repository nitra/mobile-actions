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

### Спільний bucket для release coordination

Замість `buckets` застосунок може задати `"sharedStorage": { "bucket": "назва-bucket", "app": "ідентифікатор-застосунку" }` у `.forgejo/mobile.json`. Ідентифікатор `app` містить лише малі латинські літери, цифри та дефіси. Скрипти зберігають записи в `apps/<app>/<android|ios>/records/`, а locks — у `apps/<app>/<android|ios>/locks/`. IAM має надавати відповідній release identity доступ лише до її шляхів і дозволяти append-only записи в `records`.

Стара конфігурація `buckets` продовжує використовувати старі шляхи. Перехід на `sharedStorage` змінює розташування всіх reservations і recovery records: перед перемиканням потрібно узгодити міграцію, зупинити старі release jobs та перевірити незавершені операції. Наявний bucket сам по собі не переносить попередній стан.

Перевірка спільного layout:

```sh
MOBILE_CONFIG="$PWD/tests/mobile.shared.json" bun tests/shared-reservation-check.mjs
```

Для Capacitor-застосунків, які пакують web assets локально, `web.mode` може бути `bundled`. Тоді під час перевірки IPA/AAB скрипти вимагають непорожній `public/index.html`, JavaScript із відповідним `web.environmentMarkers.<dev|ua>` та відсутність remote `server.url`. Ця перевірка маркера доповнює перевірку належного Vite build mode і не доводить коректність усього вмісту збірки. `apple.configuration` дозволяє вибрати Xcode configuration окремо від scheme. `androidRuntimeResources` за потреби явно перелічує runtime drawable ресурси, які потрібно перевірити в AAB; типовий список не змінено.

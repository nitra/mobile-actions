# nitra/mobile-actions

Релізи Capacitor-застосунків у Google Play та App Store для GitHub Actions і
сумісних раннерів Forgejo: збірка з підписом, перевірка артефакту, резервування
номера збірки, блокування релізу в Cloud Storage, відновлення після збою.

## Підключення

У репозиторії застосунку лежить `.forgejo/mobile.json` — приклад із усіма
полями: [tests/mobile.example.json](tests/mobile.example.json).

```yaml
- uses: https://github.com/nitra/mobile-actions/setup@<повний SHA коміту>
- run: node "$MOBILE_RELEASE/build-ios-signed.mjs"
```

Посилайтеся лише на повний SHA коміту: ці скрипти отримують ключі підпису та
токени магазинів.

### Окремий застосунок на середовище

`environments.dev` / `environments.ua` накладаються на спільні поля за `MOBILE_ENV`
(без `MOBILE_ENV` скрипти падають, щоб не звернутися до чужого застосунку).
Приклад: [tests/mobile.two-apps.json](tests/mobile.two-apps.json).

| Поле | Типово |
| --- | --- |
| `versionPrefix` | `1.0` |
| `play.bootstrapFloor`, `apple.bootstrapFloor` | 109, без порогу |
| `apple.legacyBuild` (`pattern`, `max`) | лише номери ≤100 |
| `apple.draftMigration` (`id`, `fromVersion`, `releaseNotes`) | без міграції наявної чернетки |
| `apple.workspace`, `apple.buildSettings` (`{number}`) | `ios/App/App.xcodeproj`, без додаткових |
| `apple.signingIdentity` | `iPhone Distribution` |
| `apple.certificateSha256` | інакше зі змінної `IOS_CERTIFICATE_SHA256` |
| `apple.certificateSha1` | будь-який сертифікат тимчасового keychain |
| `android.gradleTask`, `android.initScript` | `bundleRelease`, без init script |
| `firebase.iosBundleId`, `firebase.projectId` | `appId`, `gcpProject` |

## Спільні CI-кроки (Forgejo)

| Action | Призначення |
| --- | --- |
| `setup-bun-deps` | Node, Bun, `bun install --frozen-lockfile`; з `CAPAWESOME_NPM_TOKEN` — приватний registry |
| `setup-manifest-registry` | вхід в Artifact Registry через WIF, змінна `VERSION` |
| `publish-manifests` | `kubectl kustomize` overlay → `flux push artifact` |

Значення проєкту (сервісний акаунт, registry) передаються входами з репозиторію
застосунку.

## Вимоги

- Node 18.17 або новіший, JDK 21; для iOS — macOS з Xcode. Python не потрібен,
  залежностей з npm немає.
- Середовища застосунку називаються `dev` та `ua`; `ua` публікується у production.
- Ключі, паролі й токени передаються змінними середовища з секретів репозиторію
  застосунку. У цьому репозиторії їх немає і не повинно бути.

## Тести

Покрито місця, де помилка дорога: підписи, вивантаження, commit і відправка на
review, блокування, номери збірок. Для решти скриптів перевіряється, що без
вхідних даних вони падають з помилкою.

```sh
export MOBILE_CONFIG="$PWD/tests/mobile.example.json"
bun test ./release/*.test.mjs ./tests/*.test.mjs
```

### Спільний bucket для release coordination

Замість `buckets` застосунок може задати `"sharedStorage": { "bucket": "назва-bucket", "app": "ідентифікатор-застосунку" }` у `.forgejo/mobile.json`. Ідентифікатор `app` містить лише малі латинські літери, цифри та дефіси. Скрипти зберігають записи в `apps/<app>/<android|ios>/records/`, а locks — у `apps/<app>/<android|ios>/locks/`. IAM має надавати відповідній release identity доступ лише до її шляхів і дозволяти append-only записи в `records`.

Стара конфігурація `buckets` продовжує використовувати старі шляхи. Перехід на `sharedStorage` змінює розташування всіх reservations і recovery records: перед перемиканням потрібно узгодити міграцію, зупинити старі release jobs та перевірити незавершені операції. Наявний bucket сам по собі не переносить попередній стан.

Перевірка спільного layout:

```sh
MOBILE_CONFIG="$PWD/tests/mobile.shared.json" bun tests/shared-reservation-check.mjs
```


`apple.configuration` дозволяє вибрати Xcode configuration окремо від scheme. `androidRuntimeResources` за потреби явно перелічує runtime drawable ресурси, які потрібно перевірити в AAB; типовий список не змінено.

Для одноразового використання наявної iOS-чернетки `apple.draftMigration` задає її точний `id`,
поточну версію `fromVersion` і погоджені `releaseNotes` як мапу локалей до тексту. Скрипт перевіряє,
що чернетка ще редагується, не має build і її нотатки не змінилися, після чого прив'язує перевірений
build та змінює номер версії. Інші дані чернетки залишаються в App Store Connect. Якщо результат
запиту невизначений, запис спроби блокує повтор до ручного звірення. Наступні версії створюються як звичайно.

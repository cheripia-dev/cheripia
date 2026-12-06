# Testing

変更の検証・テストの追加を行う人向け。

[Contribution guide](../../CONTRIBUTING.md)

You can run non-backend tests by executing following commands:
```sh
pnpm --filter frontend test
pnpm --filter misskey-js test
```

Backend tests require manual preparation of servers. See the next section for more on this.

## Backend
There are four types of test codes for the backend:
- Unit tests: [`/packages/backend/test/unit`](/packages/backend/test/unit) (misskey upstream)
- Fork-only unit tests: [`/packages/backend/test/unit-cheripia`](/packages/backend/test/unit-cheripia) (cherrypick + cheripia)
- Single-server E2E tests: [`/packages/backend/test/e2e`](/packages/backend/test/e2e)
- Multiple-server E2E tests: [`/packages/backend/test-federation`](/packages/backend/test-federation)

The unit tests are split into upstream-derived tests and fork-only tests.
`test` runs both, while the dedicated commands run only one side:

| Command | Contents |
| --- | --- |
| `pnpm --filter backend test` | Both upstream and fork-only unit tests |
| `pnpm --filter backend test:unit:upstream` | `test/unit` + `src/**/*.test.ts` |
| `pnpm --filter backend test:unit:cheripia` | `test/unit-cheripia` only |

Some fork-only files are whole copies that still contain upstream tests (e.g. `UserEntityService`, `CheckModeratorsActivityProcessorService`, `activitypub`). This duplication is intentional.

### Running Unit Tests or Single-server E2E Tests
1. Create a config file:
```sh
cp .github/misskey/test.yml .config/
```

2. Start DB and Redis servers for testing:
```sh
docker compose -f packages/backend/test/compose.yml up
```
Instead, you can prepare an empty (data can be erased) DB and edit `.config/test.yml` appropriately.

3. Run all tests:
```sh
pnpm --filter backend test     # unit tests (both upstream and fork-only)
pnpm --filter backend test:e2e # single-server E2E tests
```
If you want to run a specific test, run as a following command:
```sh
pnpm --filter backend test -- packages/backend/test/unit/activitypub.ts
pnpm --filter backend test:e2e -- packages/backend/test/e2e/nodeinfo.ts
```

### Running Multiple-server E2E Tests
See [`/packages/backend/test-federation/README.md`](/packages/backend/test-federation/README.md).

## Frontend
Frontend unit tests are also split into upstream (`test/unit/`) and fork-only (`test/unit-cheripia/`) directories.
`test` runs both, while the dedicated commands run only one side:

```sh
pnpm --filter frontend test                   # both
pnpm --filter frontend test:unit:upstream     # test/unit only
pnpm --filter frontend test:unit:cheripia     # test/unit-cheripia only
```

## Continuous integration
Misskey uses GitHub Actions for executing automated tests.
Configuration files are located in [`/.github/workflows`](/.github/workflows).

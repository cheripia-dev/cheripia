## test-federation
Test federation between two Misskey servers: `a.test` and `b.test`.

Before testing, you need to build the entire project, and change working directory to here:
```sh
pnpm build
cd packages/backend/test-federation
```

First, you need to start servers by executing following commands:
```sh
bash ./setup.sh
NODE_VERSION=26.13.1 docker compose up --scale tester=0
```

Then you can run all tests by a following command:
```sh
NODE_VERSION=26.13.1 docker compose run --no-deps --rm tester
```

For testing a specific file, run a following command:
```sh
NODE_VERSION=26.13.1 docker compose run --no-deps --rm tester -- pnpm -F backend test:fed packages/backend/test-federation/test/user.test.ts
```

### Running upstream-only tests

`test-federation/test` には upstream 由来の連合テストが配置されている。upstream のみを実行するには:

```sh
NODE_VERSION=26.13.1 docker compose run --no-deps --rm tester -- pnpm -F backend test:fed:upstream
```

### Running fork-only (cheripia) tests

`test-federation/test-cheripia` には fork 独自の連合テストが分離されている。fork 独自テストのみを実行するには:

```sh
NODE_VERSION=26.13.1 docker compose run --no-deps --rm tester -- pnpm -F backend test:fed:cheripia
```

`test:fed` は upstream (`test/`) と fork 独自 (`test-cheripia/`) の両方を実行する。
fork 独自テストの個別実行は `test:fed:cheripia` にファイルパスを追加する:

```sh
NODE_VERSION=26.13.1 docker compose run --no-deps --rm tester -- pnpm -F backend test:fed:cheripia packages/backend/test-federation/test-cheripia/clip.test.ts
```

### Stub host (`z.test`)

署名付き配送の差し出しと受信観測を担うスタブホストについては [README.z.test.md](README.z.test.md) を参照。

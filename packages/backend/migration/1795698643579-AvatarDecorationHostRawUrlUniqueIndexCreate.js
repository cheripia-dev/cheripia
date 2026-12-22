/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isConcurrentIndexMigrationEnabled } from './js/migration-config.js';

const INDEX_NAME = 'IDX_avatar_decoration_host_raw_url_md5';
const TABLE_NAME = 'avatar_decoration';

// src/misc/is-duplicate-key-value-error.tsと同じ判定。migrationは自己完結が既定なのでここで定義する
function isDuplicateKeyValueError(e) {
    return typeof e?.code === 'string' ? e.code === '23505' : e?.driverError?.code === '23505';
}

// CONCURRENTLY作成のunique_violationは「整理の完了後に増えた重複」が原因で、整理の再実行で解消できる。
// 再実行はuserテーブルの全スキャンを伴うため上限を設ける
const MAX_CREATE_ATTEMPTS = 3;

export class AvatarDecorationHostRawUrlUniqueIndexCreate1795698643579 {
    name = 'AvatarDecorationHostRawUrlUniqueIndexCreate1795698643579';

    // CREATE UNIQUE INDEX CONCURRENTLYはトランザクション内で実行できないため、フラグ有効時はこのmigrationにtransactionを張らない。
    // フラグ無効時は前のmigrationと単一トランザクションを共有するが、他セッションの書き込みは止まらないのでup()で自前にロックを取る
    transaction = isConcurrentIndexMigrationEnabled() ? false : undefined;

    /**
     * @param {QueryRunner} queryRunner
     */
    async up(queryRunner) {
        if (isConcurrentIndexMigrationEnabled()) {
            await this.upConcurrently(queryRunner);
        } else {
            // 整理からインデックス作成までの窓で古いプロセス(ローリングデプロイ中)が挿入した重複行は23505になり、
            // migrationsTransactionMode='all'(既定)ではmigration全体がロールバックする。
            // SHARE ROW EXCLUSIVE lockで作成以降のINSERT/UPDATEを止め、同じトランザクション内で整理を(冪等)再実行してから作成する
            await queryRunner.query(`DROP INDEX IF EXISTS "${INDEX_NAME}"`);
            await queryRunner.query(`SET LOCAL statement_timeout = 0`);
            await queryRunner.query(`LOCK TABLE "${TABLE_NAME}" IN SHARE ROW EXCLUSIVE MODE`);
            await this.deduplicateByHostAndRawUrl(queryRunner);
            await queryRunner.query(`CREATE UNIQUE INDEX "${INDEX_NAME}" ON "${TABLE_NAME}" ("host", md5("rawUrl"))`);
        }
    }

    /**
     * @param {QueryRunner} queryRunner
     */
    async down(queryRunner) {
        // 削除した重複行と書き換えた参照は復元できないので、巻き戻せるのはインデックスの削除のみ。
        // CONCURRENTLYは使わない: TypeORMのundoLastMigrationはtransaction=falseを無視して
        // migrationsTransactionModeが'none'で無い限り常にトランザクションを開始するため、必ず25001で失敗する。
        // 非CONCURRENTLYのDROPでも、失敗したCONCURRENTLY作成が残した無効なインデックスは削除できる
        await queryRunner.query(`DROP INDEX IF EXISTS "${INDEX_NAME}"`);
    }

    /**
     * CONCURRENTLY経路。CREATE INDEX CONCURRENTLYは他の書き込みを止められないため、
     * 作成完了までに古いプロセスが重複行を挿入する窓がある。
     * 作成がunique_violationで失敗したら、整理の再実行と作り直しで収束する。
     * @param {QueryRunner} queryRunner
     */
    async upConcurrently(queryRunner) {
        // 既に「有効かつUNIQUE」なインデックスが在る(前回の完走)なら何もしない。
        // indisuniqueも確認しないと、旧版migrationが残した非UNIQUE(indisvalid=true)の置き換え対象を見逃す。
        // 失敗したCONCURRENTLY作成の残骸はindisvalid=falseなので条件を通過し、ループ先頭のDROPで消える
        const valid = await queryRunner.query(`
            SELECT "indisvalid", "indisunique" FROM "pg_index"
            INNER JOIN "pg_class" ON "pg_index"."indexrelid" = "pg_class"."oid"
            WHERE "pg_class"."relname" = '${INDEX_NAME}'
        `);
        if (valid.length > 0 && valid[0].indisvalid === true && valid[0].indisunique === true) {
            return;
        }

        // transaction=falseのmigrationにはSET LOCALが効くトランザクションが無いので、
        // セッションレベルでstatement_timeoutを無効にし、ループ後にRESETで元値へ戻す
        // (statement_timeout設定環境でCREATE UNIQUE INDEX CONCURRENTLYとANALYZEが57014で中断されるのを防ぐ)
        await queryRunner.query(`SET statement_timeout = 0`);
        try {
            for (let attempt = 1; attempt <= MAX_CREATE_ATTEMPTS; attempt++) {
                // 前の試行が残した無効インデックスの残骸を消す(transaction=falseなのでautocommitで DROPできる)
                await queryRunner.query(`DROP INDEX IF EXISTS "${INDEX_NAME}"`);

                // 整理を自前の短いトランザクションで実行する(transaction=falseのmigrationにはトランザクションが張られず、SET LOCALとON COMMIT DROPが要するため)
                await queryRunner.startTransaction();
                try {
                    await this.deduplicateByHostAndRawUrl(queryRunner);
                    await queryRunner.commitTransaction();
                } catch (e) {
                    await queryRunner.rollbackTransaction().catch(() => {});
                    throw e;
                }

                try {
                    await queryRunner.query(`CREATE UNIQUE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" ("host", md5("rawUrl"))`);
                    // CONCURRENTLY作成は統計を収集しないため、インデックスを有効にするANALYZEで補う
                    await queryRunner.query(`ANALYZE "${TABLE_NAME}"`);
                    return;
                } catch (e) {
                    if (!isDuplicateKeyValueError(e)) throw e;
                    // 残骸の無効インデックスはループ先頭でDROPする
                }
            }

            throw new Error(
                `CREATE UNIQUE INDEX CONCURRENTLY "${INDEX_NAME}" failed after ${MAX_CREATE_ATTEMPTS} attempts: ` +
                `duplicate (host, rawUrl) rows keep appearing while building the index. ` +
                `Stop the old Misskey processes (rolling deploy in progress) so that the pre-index ` +
                `code paths cannot insert new duplicates, then run the migration again.`,
            );
        } finally {
            // 失敗時に元のエラーをRESETの失敗で隠さない(接続が切れている場合など)
            await queryRunner.query(`RESET statement_timeout`).catch(() => {});
        }
    }

    /**
     * 前のmigration(1795147371786-AvatarDecorationHostRawUrlUniqueIndex.js)と同じ整理処理。
     * migrationは自己完結が既定なのでSQLもこちらに置く。トランザクション内で実行すること。
     * @param {QueryRunner} queryRunner
     */
    async deduplicateByHostAndRawUrl(queryRunner) {
        // 重複ペア(重複行id -> 保持行id)を最初に構築する(削除と書き換えの間のINSERTで集約対象がずれるため)。
        // window関数で1スキャンごとに(host, md5(rawUrl))グループの最小idを求める。
        // ON COMMIT DROPでコミット時に一時テーブルが消える
        await queryRunner.query(`SET LOCAL statement_timeout = 0`);
        // 共有トランザクション内で前のmigrationが作ったTEMP TABLEはコミット時まで残っているので、再実行前に消す
        await queryRunner.query(`DROP TABLE IF EXISTS "tmp_avatar_decoration_dupe_pairs"`);
        await queryRunner.query(`
            CREATE TEMP TABLE "tmp_avatar_decoration_dupe_pairs" ON COMMIT DROP AS
            SELECT "id" AS "dupe_id", "keep_id"
            FROM (
                SELECT "id",
                    first_value("id") OVER (PARTITION BY "host", md5("rawUrl") ORDER BY "id") AS "keep_id"
                FROM "avatar_decoration"
                WHERE "host" IS NOT NULL AND "rawUrl" IS NOT NULL
            ) "d"
            WHERE "id" <> "keep_id"
        `);

        // CREATE TEMP TABLE ... AS後の一時テーブルは統計情報が無く(reltuples = -1)、
        // プランナがuser行ごとに一時テーブルを再スキャンするプランを選ぶと大規模テーブルで実質ハングする。
        // ANALYZEは低コストで実際の行数をプランナに渡す
        await queryRunner.query(`ANALYZE "tmp_avatar_decoration_dupe_pairs"`);

        // 重複が無い場合は、userテーブルの全スキャンとDELETEを省略する
        const [{ exists }] = await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM "tmp_avatar_decoration_dupe_pairs") AS "exists"`);
        if (!exists) {
            return;
        }

        // jsonb_setはobject要素にのみ適用する(スカラー要素が混ざっても書き換えが失敗しない)。
        // LATERAL式内のCASEが非配列値を空配列へ変換済みなため、jsonb_typeofフィルタは不要
        // (フィルタはカーディナリティをプランナに隠し、不適切なネストループプランを誘発する)
        await queryRunner.query(`
            UPDATE "user" "u"
            SET "avatarDecorations" = "sub"."new_value"
            FROM (
                SELECT "src"."id" AS "user_id",
                    jsonb_agg(
                        CASE
                            WHEN p."keep_id" IS NOT NULL AND jsonb_typeof(e."elem") = 'object'
                                THEN jsonb_set(e."elem", '{id}', to_jsonb(p."keep_id"))
                            ELSE e."elem"
                        END
                        ORDER BY e."ord"
                    ) AS "new_value"
                FROM "user" "src"
                CROSS JOIN LATERAL jsonb_array_elements(
                    CASE
                        WHEN jsonb_typeof("src"."avatarDecorations") = 'array' THEN "src"."avatarDecorations"
                        ELSE '[]'::jsonb
                    END
                ) WITH ORDINALITY AS e("elem", "ord")
                LEFT JOIN "tmp_avatar_decoration_dupe_pairs" p ON p."dupe_id" = e."elem" ->> 'id'
                GROUP BY "src"."id"
            ) "sub"
            WHERE "u"."id" = "sub"."user_id"
                AND "sub"."new_value" IS DISTINCT FROM "u"."avatarDecorations"
        `);

        await queryRunner.query(`
            DELETE FROM "avatar_decoration"
            WHERE "id" IN (SELECT "dupe_id" FROM "tmp_avatar_decoration_dupe_pairs")
        `);
    }
}

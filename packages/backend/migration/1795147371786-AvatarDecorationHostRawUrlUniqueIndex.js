/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export class AvatarDecorationHostRawUrlUniqueIndex1795147371786 {
    name = 'AvatarDecorationHostRawUrlUniqueIndex1795147371786';

    /**
     * @param {QueryRunner} queryRunner
     */
    async up(queryRunner) {
        // 次のmigration(1795698643579-AvatarDecorationHostRawUrlUniqueIndexCreate.js)が
        // UNIQUE (host, md5(rawUrl))インデックスを作れるよう、既存の重複行を集約するデータ準備。
        // 整理とインデックス作成はトランザクションにまとめられないため分けている(詳細は作成側migration参照)
        // SET LOCAL statement_timeout = 0: 後続のuserテーブルスキャンがアプリ側のstatement_timeoutを超える可能性がある。
        // migrationsTransactionMode='all'(既定)ではSET LOCALの有効範囲は後続migrationへ波及する
        await queryRunner.query(`SET LOCAL statement_timeout = 0`);

        await this.deduplicateByHostAndRawUrl(queryRunner);
    }

    /**
     * @param {QueryRunner} queryRunner
     */
    async down(queryRunner) {
        // 削除した重複行と書き換えたuser.avatarDecorationsは、各ユーザーがどの行を参照していたか
        // 特定できないため復元できない。down()でスキーマを巻き戻す処理は無い
        // (インデックスの削除は作成migrationのdown()が担う)
    }

    /**
     * (host, md5(rawUrl))の重複行をid最小の行へ集約する。
     * このmigrationのup()とインデックス作成migrationの両方から呼ばれる。
     * トランザクション内で実行すること(SET LOCALとCREATE TEMP TABLE ... ON COMMIT DROPが要する)。
     * @param {QueryRunner} queryRunner
     */
    async deduplicateByHostAndRawUrl(queryRunner) {
        // 重複ペア(重複行id -> 保持行id)を最初に構築する(削除と書き換えの間のINSERTで集約対象がずれるため)。
        // window関数で1スキャンごとに(host, md5(rawUrl))グループの最小idを求める。
        // ON COMMIT DROPでコミット時に一時テーブルが消える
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

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// このmigrationは、同じブランチで追加した重い2本
// (1795147371786-AvatarDecorationHostRawUrlUniqueIndex.js と
// 1795698643579-AvatarDecorationHostRawUrlUniqueIndexCreate.js)より意図的に後ろのタイムスタンプを持つ。
//
// 既定のmigrationsTransactionMode='all'では、未適用のmigrationが単一トランザクションで実行される。
// ALTER TABLE "user" ADD COLUMNが取得するACCESS EXCLUSIVEロックは、そのトランザクションが
// コミットするまで保持される。そのためこのmigrationを先に置くと、後続のuser全行のUPDATE(重複整理)と
// 非CONCURRENTLYのCREATE UNIQUE INDEXの間、他セッションからのuserへのSELECTがブロックされる。
// 認証を含むほとんどのAPIがuserを読み取るため、大規模インスタンスでは実質的な全停止に相当する。
// 最後に置けば、ロックはこの短いALTERの間だけ保持される。
export class UserDecorationsUri1796904245683 {
    name = 'UserDecorationsUri1796904245683';

    /**
     * @param {QueryRunner} queryRunner
     */
    async up(queryRunner) {
        await queryRunner.query('ALTER TABLE "user" ADD "decorationsUri" character varying(512)');
    }

    /**
     * @param {QueryRunner} queryRunner
     */
    async down(queryRunner) {
        await queryRunner.query('ALTER TABLE "user" DROP COLUMN "decorationsUri"');
    }
};

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// このmigrationは、同じブランチで追加した重い2本(1795147371786 / 1795698643579)より意図的に後ろのタイムスタンプを持つ。
// migrationsTransactionMode='all'(既定)で先に置くと、ALTER TABLEのACCESS EXCLUSIVEロックが
// 後続のuser全行UPDATE(重複整理)と非CONCURRENTLYのCREATE UNIQUE INDEXの間ずっと保持され、
// userを読むほぼ全APIがブロックされて実質的な全停止になる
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

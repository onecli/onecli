/*
  Warnings:

  - You are about to drop the column `sign_in_provider` on the `users` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "users" DROP COLUMN "sign_in_provider";

-- Adds the TPO (Training and Placement Officer) role and placement interviews.

-- AlterTable
ALTER TABLE `User` MODIFY `role` ENUM('ADMIN', 'FACULTY', 'STUDENT', 'COUNSELLOR', 'SALES', 'MARKETING', 'TELECALLER', 'ACCOUNTS', 'EXAM_COORDINATOR', 'TPO') NOT NULL;

-- AlterTable
ALTER TABLE `UserRole` MODIFY `role` ENUM('ADMIN', 'FACULTY', 'STUDENT', 'COUNSELLOR', 'SALES', 'MARKETING', 'TELECALLER', 'ACCOUNTS', 'EXAM_COORDINATOR', 'TPO') NOT NULL;

-- CreateTable
CREATE TABLE `Interview` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `studentId` INTEGER NOT NULL,
    `company` VARCHAR(191) NOT NULL,
    `jobRole` VARCHAR(191) NOT NULL,
    `scheduledAt` DATETIME(3) NOT NULL,
    `mode` ENUM('IN_PERSON', 'ONLINE', 'PHONE') NOT NULL DEFAULT 'IN_PERSON',
    `location` TEXT NULL,
    `notes` TEXT NULL,
    `status` ENUM('SCHEDULED', 'SELECTED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'SCHEDULED',
    `resultNote` TEXT NULL,
    `decidedAt` DATETIME(3) NULL,
    `groupKey` VARCHAR(191) NULL,
    `createdById` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Interview_studentId_idx`(`studentId`),
    INDEX `Interview_status_scheduledAt_idx`(`status`, `scheduledAt`),
    INDEX `Interview_groupKey_idx`(`groupKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Interview` ADD CONSTRAINT `Interview_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Interview` ADD CONSTRAINT `Interview_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;


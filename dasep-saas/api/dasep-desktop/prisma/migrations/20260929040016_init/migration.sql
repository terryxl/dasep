-- CreateTable
CREATE TABLE `app_instances` (
    `id` VARCHAR(191) NOT NULL,
    `instanceName` VARCHAR(191) NOT NULL,
    `platform` VARCHAR(191) NULL,
    `version` VARCHAR(191) NULL,
    `lastSeenAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

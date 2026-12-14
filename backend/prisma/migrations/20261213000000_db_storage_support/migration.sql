-- CreateTable
CREATE TABLE `db_storage_configs` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `connected_account_id` CHAR(36) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `db_type` VARCHAR(32) NOT NULL,
    `connection_encrypted` TEXT NOT NULL,
    `quota_bytes` BIGINT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `db_storage_configs_connected_account_id_key`(`connected_account_id`),
    INDEX `db_storage_configs_user_id_idx`(`user_id`),
    INDEX `db_storage_configs_user_id_status_idx`(`user_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `db_storage_configs` ADD CONSTRAINT `db_storage_configs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `db_storage_configs` ADD CONSTRAINT `db_storage_configs_connected_account_id_fkey` FOREIGN KEY (`connected_account_id`) REFERENCES `connected_accounts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- WYL DB MySQL 8.0 初始测试夹具（覆盖常用类型、主键、外键、索引、CHECK、视图、中文注释、保留字列名）
SET NAMES utf8mb4;

CREATE DATABASE IF NOT EXISTS `wyl_test` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
USE `wyl_test`;

CREATE TABLE IF NOT EXISTS `t_customer` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '客户主键',
  `code` VARCHAR(32) NOT NULL COMMENT '客户编码',
  `name` VARCHAR(120) NOT NULL COMMENT '客户名称（含中文测试）',
  `is_vip` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否 VIP',
  `balance` DECIMAL(18, 2) NOT NULL DEFAULT 0.00 COMMENT '账户余额',
  `status` ENUM('active', 'frozen', 'closed') NOT NULL DEFAULT 'active' COMMENT '状态',
  `profile_json` JSON NULL COMMENT '扩展信息',
  `remark` TEXT NULL COMMENT '备注',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_customer_code` (`code`),
  KEY `idx_customer_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='客户主表';

CREATE TABLE IF NOT EXISTS `t_order` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '订单 ID',
  `order_no` VARCHAR(40) NOT NULL COMMENT '订单编号',
  `customer_id` BIGINT UNSIGNED NOT NULL COMMENT '客户 ID',
  `amount` DECIMAL(14, 2) NOT NULL COMMENT '订单金额',
  `order` INT NOT NULL DEFAULT 1 COMMENT '保留字列名测试',
  `paid_flag` BIT(1) NOT NULL DEFAULT b'0' COMMENT '是否已支付',
  `payload` BLOB NULL COMMENT '二进制附件预览',
  `order_date` DATE NOT NULL COMMENT '下单日期',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_order_no` (`order_no`),
  KEY `idx_order_customer_date` (`customer_id`, `order_date`),
  CONSTRAINT `fk_order_customer` FOREIGN KEY (`customer_id`) REFERENCES `t_customer` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `chk_order_amount` CHECK (`amount` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='订单表';

CREATE TABLE IF NOT EXISTS `t_no_pk_log` (
  `event_time` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '事件时间',
  `level` VARCHAR(16) NOT NULL COMMENT '日志级别',
  `message` VARCHAR(255) NOT NULL COMMENT '日志内容'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='无主键日志表（用于测试只读提示）';

CREATE OR REPLACE VIEW `v_customer_orders` AS
SELECT c.id AS customer_id,
       c.code,
       c.name,
       COUNT(o.id) AS order_count,
       COALESCE(SUM(o.amount), 0) AS total_amount
FROM `t_customer` c
LEFT JOIN `t_order` o ON o.customer_id = c.id
GROUP BY c.id, c.code, c.name;

-- 目标对比测试库（用于 M4 结构比较、M5 迁移、M6 数据比较）
CREATE DATABASE IF NOT EXISTS `wyl_test_target` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
USE `wyl_test_target`;

CREATE TABLE IF NOT EXISTS `t_customer` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '客户主键',
  `code` VARCHAR(32) NOT NULL COMMENT '客户编码',
  `name` VARCHAR(80) NOT NULL COMMENT '客户名称',
  `is_vip` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否 VIP',
  `balance` DECIMAL(18, 2) NOT NULL DEFAULT 0.00 COMMENT '账户余额',
  `legacy_flag` VARCHAR(10) NULL COMMENT '目标多出列',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_customer_code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='客户主表（目标）';

-- 写入示例数据
USE `wyl_test`;
INSERT IGNORE INTO `t_customer` (`id`, `code`, `name`, `is_vip`, `balance`, `status`, `profile_json`, `remark`) VALUES
  (1, 'C001', '华东数字科技', 1, 128000.50, 'active', '{"tier":"gold","region":"上海"}', '核心客户'),
  (2, 'C002', '星辰信息集团', 0, 3420.00, 'active', '{"tier":"silver","region":"北京"}', NULL),
  (3, 'C003', '云端智能实验室', 1, 99500.00, 'frozen', '{"tier":"platinum","region":"杭州"}', '待续签'),
  (4, 'C004', '长安信创软件', 0, 0.00, 'closed', NULL, '已归档');

INSERT IGNORE INTO `t_order` (`id`, `order_no`, `customer_id`, `amount`, `order`, `paid_flag`, `payload`, `order_date`) VALUES
  (1, 'ORD-2026-0001', 1, 15800.00, 1, b'1', X'57594C4442', '2026-12-01'),
  (2, 'ORD-2026-0002', 1, 22400.50, 2, b'0', NULL, '2026-12-10'),
  (3, 'ORD-2026-0003', 2, 1200.00, 1, b'1', NULL, '2026-12-15'),
  (4, 'ORD-2026-0004', 3, 66000.00, 1, b'1', X'DEADBEEF', '2026-12-20');

INSERT INTO `t_no_pk_log` (`level`, `message`)
SELECT 'INFO', 'WYL DB 初始化完成'
WHERE NOT EXISTS (SELECT 1 FROM `t_no_pk_log` LIMIT 1);

USE `wyl_test_target`;
INSERT IGNORE INTO `t_customer` (`id`, `code`, `name`, `is_vip`, `balance`, `legacy_flag`) VALUES
  (1, 'C001', '华东数字科技', 1, 128000.50, 'OK'),
  (2, 'C002', '星辰信息集团（旧名）', 0, 3000.00, 'OLD'),
  (99, 'C099', '仅目标存在的客户', 0, 50.00, 'EXTRA');

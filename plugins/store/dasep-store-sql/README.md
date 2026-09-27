## dasep‑store‑sql 关系数据库存储插件

1. 对外提供统一关系数据库 CRUD 服务接口 ISqlStore
2. 管理数据库连接池，支持 SQLite / MySQL
3. DAO 封装、事务管理、数据库版本迁移脚本
4. 所有插件业务读写关系数据，统一调用本插件 cordis 服务，各个插件不再自己创建数据库连接
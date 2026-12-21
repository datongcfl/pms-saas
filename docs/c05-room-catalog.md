# C05 门店建档、房型、房间

云版基于已合并 C04（09e1b89）。继续沿用 C03 受控开店，不新增公开开店或跨店管理。当前交付为管理员目录 API，不是营业房态或生产界面。目录读取、变更均绑定认证会话当前门店以及选店版本；切换门店需要取得新版本再确认。岗位以既有 admin 规则为准，不向普通员工或客房岗位开放手工房价。

- **GET /api/saas/v1/me/catalog?selectionVersion=…**：门店、楼层、房型、房间。房间有稳定内部 UUID、房号、启用、维修锁、手工房价（整数分或 null）和版本。
- **POST /api/saas/v1/me/catalog**：同源 JSON，携带 selectionVersion 和稳定的 operationId（UUID）。动作：floor.create（code/displayName）、room_type.create（code/displayName）、room.create（roomNo/floorId/roomTypeId）、room.rename（roomId/revision/roomNo）、room.enabled（roomId/revision/enabled）、room.maintenance（roomId/revision/locked）、room.manual_rate（roomId/revision/cents）。null 清除；0 与空值不同。停用不删除、维修不改变房号；修改房号不重建内部 ID。
- 楼层和房型编码按 ASCII 大写格式标准化，在本店唯一；房号以所提交规范化文本作为原有业务标识，在本店唯一，不占用其他店同号资源。当前版本不改变已有房号语义。外键要求房、层、型属于同店。
- 每个变更走 C04 同事务：目录变更、操作回执、最小审计、最小事件。原号同参复用回执；确认新意图须用新号。新操作修改房间须带所见的房间版本，已变更或本店没有该房时返回冲突并不修改。独立受限价格表不授予 worker 权限。
- 迁移 0005：保留旧房间/楼层/房型 ID，旧楼层和房型仅补唯一的 OLD-UUID 编码；现有房间默认为启用、没有维修锁和手工价。没有破坏性 down；生产升级前按原流程验证备份恢复，不触及旧版 SQLite。0004 仍能运行原接口，C05 入口在 0005 才挂载。
- A02 当前只实测资料层按店唯一、同房号创建竞争及维护锁；未来 C06 的预订防超卖、换房、连续房和钟点缓冲不在本 PR。浏览器运行真实页面源上的 HTTP 调用，不等于完整目录界面验收。

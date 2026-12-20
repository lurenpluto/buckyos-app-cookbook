# 协助维护 BuckyOS App Cookbook

- 先读 [README](README.md) 与 [协作说明](CONTRIBUTING.md)。从具体用户场景、应用版本和已有证据开始，区分已实现能力与提案。
- 在本仓库根目录使用 Node.js 24 和 `node --test`。离线测试无需其他应用仓库、OOD、网络或用户凭据。
- 应用案例中的命令属于原项目。阅读或更新案例时，不自动部署、上架、创建分享、改权限、发送消息或调用模型。
- 工具新增输入格式时补充合成样例与拒绝路径。保持输出中缺失、零值和部分上报的区别。
- 涉及应用数据归属、离线存档、跨设备同步或同区共享时，先查[存储与同步教程](recipes/zone-data-sync.md)和[存档与共享 SKILL](skills/buckyos-zone-storage/SKILL.md)。按[数据清单](templates/storage.md)检查空设备恢复、换号、冲突和删除。
- 实现或排查用户桶条件同步、KEvent 和删除恢复时，先查[用户桶同步工具](tools/bucket-sync/README.md)和[接入 SKILL](skills/buckyos-bucket-sync/SKILL.md)。
- 开发 SKILL 应能独立复制。检查文档相对链接、示例与索引。完成时说明验证结果及未验证项。

## 改动说明

<!-- 说明解决了什么问题、改了什么以及为什么。 -->

## 验证

- [ ] `npm test` 通过
- [ ] `npm run smoke` 通过
- [ ] `npm run test:architecture` 通过（涉及测试清单或仓库结构时）
- [ ] `npm run check:public` 通过
- [ ] 涉及 `showcase/console/` 时 `npm run build:console` 与 `npm run test:console` 通过
- [ ] 涉及可选实验子项目时已运行对应 `lab:*` / `test:*` 入口

## 边界检查

- [ ] 未包含真实账号、群号、昵称、聊天记录、Prompt、凭据、本机路径或生产日志
- [ ] 示例与测试使用合成数据或占位符
- [ ] 文档与实现保持一致

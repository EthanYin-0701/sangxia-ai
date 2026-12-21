# PR Review Comments 跟进修复总结

本轮自动化任务针对 PR #32 中由 Reviewer 提出的 3 条 review comments 进行了分析、修复与验证：

1. **软链接绕过路径规则安全隐患（Comment [4995923322](https://github.com/EthanYin-0701/sangxia-ai/pull/32#discussion_r4995923322) - 已修复）**
   - **问题**：路径规则此前仅匹配词法路径（lexical path），当工作区内存在指向工作区内其它敏感目录（如 `.git/hooks`）的软链接时，规则型临时授权（如 `Edit(./src/**)`）可能意外放行对真实目标的写操作。
   - **修复**：在 `ensurePermission` 中通过 `canonicalPath` 获取真实路径并传给 `RuleCall.canonicalPath`，`ruleMatches` 中要求词法路径与规范真实路径均匹配规则才放行。
   - **测试**：在 `test/unit/claude-permissions.test.ts` 中新增针对软链接目标与真实文件的权限判定测试。

2. **单 token Bash 前缀规则记忆 key 映射不全（Comment [4995923324](https://github.com/EthanYin-0701/sangxia-ai/pull/32#discussion_r4995923324) - 已修复）**
   - **问题**：`Bash(rm:*)` 映射为 `bash:prefix:rm`，但 `bashPermissionScope` 在处理命令如 `rm notes.txt` 时会把第二 token 当作子命令生成 `bash:prefix:rm notes.txt`，导致查找不到该 key。
   - **修复**：修改 `rememberKeyForRule`，仅对 exact 命令与明确包含子命令的双 token 前缀规则（如 `git status`）返回记忆 key，单 token 前缀返回 `undefined`。
   - **测试**：在 `test/unit/claude-permissions.test.ts` 中新增单 token 前缀返回 `undefined` 的断言测试。

3. **文档与注释关于 forceAsk 描述修正（Comment [4995923329](https://github.com/EthanYin-0701/sangxia-ai/pull/32#discussion_r4995923329) - 已修复）**
   - **问题**：原文档将 `forceAsk` 一概描述为忽略所有记忆与临时授权，实际上仅 hook `ask` 与 `ignoreRemembered`（高危命令/内网URL）跳过所有授权，普通的跨工作区 `forceAsk` 依然支持已记住的精确路径授权与 key-based 临时授权，仅排除规则型临时授权。
   - **修复**：更新 `INSTRUCTIONS.md` 与 `src/harness/grants.ts` 中的注释说明。

## 验证结果
- 单元测试：`npm test`（229/229 成功）
- 类型检查：`npm run typecheck`（通过）
- 代码检查：`npm run lint`（通过）
- 文档检查：`npm run check:docs`（通过）
- 构建与冒烟测试：`npm run build && npm run smoke`（通过）

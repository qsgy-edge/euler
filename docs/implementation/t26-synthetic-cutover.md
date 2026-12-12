# T26 合成单向切换（#27）

在干净工作树根目录运行 `npm run --silent evidence:cutover`，将标准输出 JSON 保存到本地。每个杀点独占一个 `artifacts/euler-t25-*/` 合成目录，保留原件用于复算。`node --test apps/cli/test/cutover.test.ts` 另测门禁、冲突和损坏；测试创建的工作区自动清理。本票影响宿主行为和持久化验证，走 feature 分支与 PR。

## 切换边界

使用 T25 的合成 source、fresh rebuild、`first` 对照及同库交接收据，每例单独封存一个 project/session。`consumePreparation` 复验同一准备库，不重新提取。`preparation.json` 独占锁覆盖启动、旧请求隔离、切换、hook 和发送；普通 staging writer 在登记切换后拒绝打开。旧 owner 只在本地 legacy 计数表登记未决请求，不运行真实 MC。

`cutover.sqlite` 的短事务对 scope、准备库收据、owner、epoch、隔离集合做比较，原子写入 Euler、epoch 2 和不可改写的 lifecycle。`fence.sqlite` 在旧请求登记时固定请求身份集合，通过 SQLite ATTACH、DELETE journal 和 FULL 同步参与同一事务，独立否决单库回滚，不单独选举 owner。快照恢复有 gap、身份不匹配或缺证时禁发。不覆盖整个合成目录连同独立围栏被同时无痕回滚的情形。

提交后由 `AgentRun` 冻结并登记请求，经过 `startModel` 和 `maySend` 后仅交给本地 receiver。普通启动不重发；显式合成 `repair` 以新 epoch、run 和 assembly 执行新的合成任务，保留未知尝试。测试中的恢复风险接受只针对本地合成后继，不授权真实重试。

## Windows 观测

实现 `ac529198e12825aa0fdc5bf042ad014612063475`，Windows 10.0.28120 x64、Node v24.18.0、SQLite 3.53.1。本地 `artifacts/t26-ac52919.json` SHA-256：`0acff6096436136734f2091aa35da2b14785ef910f48055ceee4f793089c2ee6`。`fixtures/first-turn.json` 和 `fixtures/t25-shadow.json` 的 SHA-256 分别为 `b281d60fc6c6a1c65a97f31b628d4e4ceeeea2a550400f05c04838fd6ae53d04`、`b375fde4bde9dda8283fb5330fafd49131175e82da5dcd19e47af702af64aa4a`。

| SIGKILL 检查点 | 重启 owner | 已交付次数 | 后续 |
| --- | --- | ---: | --- |
| quiesce、exit、before、during | MC / 1 | 0 | 复核后取消，再切换 |
| after | Euler / 2 | 0 | 首次请求 |
| opened（run 已创建，尚无 assembly） | Euler / 2 | 0 | 封存原 run，以关联的新 run 修复至 3 |
| hook、assembly、started | Euler / 2 | 0 | 显式修复至 3 |
| received | Euler / 2 | 1 | 旧尝试仍未知，显式修复至 3 |
| finished | Euler / 2 | 1 | 正常新请求 |

每例 `site.layout.evidence` 下保存切换库、围栏和 Core 库的前后快照、接收原文、启动配置和选择结果、取消结果及适用的取消后快照、退出记录、子进程输出及准备证据。`files` 列出固定文件名和摘要。对本机保留的原件，在核对报告摘要后逐例调用 `scripts/cutover-verifier.ts` 的 `verifyCase(case)`，用 JSON 比较返回值与该例的 `{before,after,exit}`；复算不启动宿主。

仅覆盖本机合成机制。真实 MC、生产 owner、真实 provider、D7.5 基线与阈值、真实 canary 及其他宿主均无本票验收证据。

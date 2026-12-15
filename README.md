# Bash 长命令策略

这是一个 DeepSeek Harness（DSH）插件，用于管理主 agent 和子 agent 的本地 Bash 长命令。完整行为见[插件详情](docs/DETAIL.md)。

## 安装

插件要求 DSH 版本满足 `^0.2.3-alpha.4`。先将仓库放到运行 DSH 的机器上，并保留该目录。本地安装会链接到这个目录。请勿与旧版 `@local/dsh-jobs-policy` 同时启用。

### 通过 Web 界面安装

1. 在 DSH 的「插件」页面选择「添加插件」→「安装第三方插件」。
2. 输入本仓库的绝对路径，也就是包含 `package.json` 的目录，然后确认安装。
3. 在「已安装插件」中确认「Bash 长命令策略」已启用。如果界面提示重启，请重启 DSH。

### 通过命令行安装

在本仓库根目录运行以下命令。`web` 是 Web profile 的名称，使用其他 profile 时请替换它。

```sh
dsh plugin --profile web add "$PWD"
```

安装完成后，启动或重启对应 profile 的 DSH。

# Claude Code mods

三个 Claude Code 的 mod（基于 function hooks 的插件）。

## gcp-billing — GCP 计费面板

在聊天旁边开一个“GCP 计费”面板，每分钟用 `gcloud compute instances list` 查询当前项目的虚拟机：

- 赠金余额推算：用 `/gcp-credit 125.50@2027-01-15 10@2027-11-04` 填一次控制台 Billing > Credits 里每笔可用赠金的“剩余金额@结束日期”（只填一个总额如 `/gcp-credit 166.66` 也行，但就没有到期日），之后从审计日志还原每台虚拟机的开关机时间，按单价扣掉机器费、启动盘费和存储费，并按近 7 天日均估算还能用几天。填了结束日期时，面板按笔显示到期日和剩余天数；花费按“最早到期的先扣”分到各笔（和控制台的扣法一致），并估算按近 7 天的用量到期前会有多少用不完而作废。读不到真实余额，不含下行流量和税；审计日志只保留 30 天，建议每两三周按控制台校准一次。每次重设时会用“控制台实际花掉 ÷ 推算花掉”算出校准系数（限制在 0.7–1.6），之后的推算乘上它，把流量、hyperdisk IOPS 等日志算不到的部分按比例补进来
- 运行中的机器：机型、区域、Spot/按需、磁盘、已运行时长、每小时单价和估算费用
- 已停止的机器：列出来，并提示磁盘仍按月计费
- 存储费：自定义镜像、未挂载的磁盘、快照、机器映像，按大小估算每月和每天的费用（每 10 分钟查一次）
- 状态栏显示运行台数和累计金额；单台运行超过 1 小时弹通知
- Colab Pro+：计算单元余额（及按 Pro+ 单价折算的美元）、当前消耗速率、正在计费的运行时数量，每 5 分钟查一次 `colab usage`（只读，不开运行时）；有多个号时分别显示并给出合计
- AutoDL（可选）：余额、已用额度、正在运行的实例（卡型、已开时长、单价、本次花费）和余额还能撑几小时，开机超过 1 小时弹通知。面板不直接访问 AutoDL，而是运行一个本地命令行的 `pane` 命令，读它输出的一行 JSON（`{"error":null,"balance":500.0,"consumption":0.0,"instances":[{"uuid","name","status","gpu","gpus","startedAt","pricePerHour"}]}`，金额单位元）。在 `%USERPROFILE%\.autodl\pane.json` 写上 `{"cli": "<脚本路径>", "python": "python", "initialCny": 500, "label": "子账号"}` 才会显示这一栏；`initialCny` 是初始额度，用来算“已用”
- `/gcp` 命令打开面板并立即刷新

要求：Windows，已安装并登录 [Google Cloud CLI](https://cloud.google.com/sdk)（`gcloud` 在 PATH 上，默认项目已设置）。

多个 GCP 号：每个号用一个单独的 gcloud 配置，面板会找出所有设了账号和项目的配置，分别显示赠金、虚拟机和存储（`default` 显示为“号 1”，`gcp2` 显示为“号 2”，依此类推）。加一个号不会切换当前激活的配置：

```
gcloud config configurations create gcp2 --no-activate
gcloud auth login --configuration=gcp2
gcloud config set project <项目 ID> --configuration=gcp2
```

给这个号设赠金基准：`/gcp-credit 号2 300@2027-03-01`。项目没开 Compute Engine API 时，面板只显示一句说明（没开就没有机器和磁盘费用），不当作错误。

Colab 部分另需：WSL 里装好官方 Colab CLI 并登录过一次，路径为 `/root/envs/colab-cli/bin/colab`（例如 `python3 -m venv /root/envs/colab-cli && /root/envs/colab-cli/bin/pip install google-colab-cli keyrings.alt`，然后运行一次 `colab usage` 按提示登录）。路径不同可改 `register.tsx` 里的 `COLAB_CLI`。没装时面板的 Colab 部分只显示错误，GCP 部分照常工作。每个号单独限时 45 秒、同时查询，一个号卡住只显示“查询超时”，不影响其他号。WSL 直连外网不通时（NAT 转发断了，CLI 刷新登录会一直等，或者误报要重新登录），面板会改走 Windows 上 Clash 的混合端口 7897（需开“允许局域网连接”），只对这次查询生效，并在面板上提示；端口不同可改 `register.tsx` 里的 `COLAB_HOST_PROXY_PORT`。

多个 Colab 号：CLI 一个主目录只存一个号的登录，再登录会覆盖。第二个号放在 WSL 的 `~/colab-acct2`（第三个 `~/colab-acct3`，依此类推），登录方法是 `mkdir -p ~/colab-acct2 && HOME=~/colab-acct2 /root/envs/colab-cli/bin/colab usage`，用了 `keyrings.alt` 的话把 `~/.config/python_keyring/keyringrc.cfg` 也复制一份到 `~/colab-acct2/.config/python_keyring/`。面板会自动找到这些目录，默认显示为“号 1”“号 2”；想改名就在该目录里放一个 `.colab-label` 文件，第一行写名字（号 1 的放在 `~/.colab-label`）。某个号只想授权部分权限（例如只给 Colab、openid 和邮箱地址，不给 GCP 和 Drive；只给 Colab 一项时后端会回 401，给邮箱时必须同时写 openid）时，在它的目录里放一个 `.colab-scopes` 文件写上要的权限，并装一个能读这个文件的启动器 `colab-scoped`（放在 `COLAB_CLI` 旁边）；面板查这个号时会自动改用它。注意 Colab FAQ 把“用多个账号绕过访问或资源用量限制”列为禁止行为。

单价表在 `plugins/gcp-billing/hooks/register.tsx` 的 `PRICES` 里，是 2026-11-09 查到的几种 G4 / G2 机型价格，不在表里的机型显示“单价未知”。估算只含机器和磁盘，不含流量，以实际账单为准。

## ink-paper-theme — 月白·青黛主题

桌面版和手机版的配色主题：灰调月白纸底、墨色文字、青黛强调色、低饱和砖红报错，背景铺一层极淡的七宝纹；夜间为冷调夜墨。终端不显示主题。

## navy-night — 深夜蓝主题

桌面版和手机版的配色主题：纯色深夜蓝背景（`#0b0f1a`），面板一层比一层略亮，冰蓝色强调色、琥珀色警告。没有背景图案和动画。终端不显示主题。主题只对已经启动的会话生效，新会话页面在发出第一条消息前是应用默认外观。

## 安装

在终端里的 Claude Code 会话中：

```
/plugin install gcp-billing --marketplace CXP-2024/claude-code-mods
/plugin install ink-paper-theme --marketplace CXP-2024/claude-code-mods
/plugin install navy-night --marketplace CXP-2024/claude-code-mods
```

第一次会问是否添加 marketplace，输入 `y`，再选安装范围（user 范围对之后所有会话生效）。

从 shell：

```
claude plugin install gcp-billing --marketplace CXP-2024/claude-code-mods
claude plugin install ink-paper-theme --marketplace CXP-2024/claude-code-mods
claude plugin install navy-night --marketplace CXP-2024/claude-code-mods
```

在桌面版里（不支持 `/plugin`）：点输入框旁的 **+** → **Plugins** → **Add marketplace**，填 `CXP-2024/claude-code-mods`，然后 **Add plugin**。

## License

MIT。各主题里的 `hooks/make-colors.js`、`make-colors.d.ts` 是 Claude Code mod 工具包自带的配色辅助文件，按工具包的说明原样复制使用。

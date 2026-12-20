# 南师通（Android）

面向**南阳师范学院（NYNU）**的轻量化统一校园 Android 客户端，当前维护开发者：**[`@niaoxin`](https://github.com/niaoxin/nynu-app)**。

本项目基于开源项目 **[航院通（hangyuantong）](https://github.com/Marchematics/hangyuantong)**（原作者 `@hobson2233`，MIT License）改造；U净洗衣模块协议与订单安全状态机参考并移植自 **[校日常（campus-daily）](https://github.com/JasonBeam/campus-daily)**（原作者 `JasonBeam`，MIT License）。完整许可声明见 [LICENSE](LICENSE)。

> 本仓库仅包含 Android 端工程与共享前端（`android/` + `web/`）。

---

## 当前版本：`v0.1.32`（`versionCode = 33`）

### 已上线功能

- **青果教务课表 + 默认校外 WebVPN**（`web/nynu_adapter.js`）
  - 默认开启校外 WrdVPN（`https://vpn.nynu.edu.cn`），可在「我的 → 账号管理 → 校外 WebVPN」切换回校内直连
  - 支持统一身份认证网页登录与 Cookie 同步（`authserver.nynu.edu.cn` → `nysyjw.nynu.edu.cn/nysfjw`）
  - 自动识别 `GBK` / `GB2312` / `GB18030` 编码，避免中文乱码
  - 已适配个人课表（单双周、非连续周、同格多课、跨天同课合并及个人信息解析）
  - 周末无课自动隐藏周六/周日，有课自动显示；课程格子增大字号，清晰展示地点、教学楼与老师
  - 自动切换**冬季 / 夏季作息时间**：
    - 冬季（10 月 1 日 – 4 月 30 日）：下午 `14:20-15:50`、`16:10-17:40`，晚上 `19:00-20:30`
    - 夏季（5 月 1 日 – 9 月 30 日）：下午 `15:00-16:30`、`16:45-18:15`，晚上 `19:30-21:00`
    - 上午保持不变
  - 精简课表左侧时间栏（移除节次数字，只保留清晰起止时间）
- **学习页**
  - 保留 **超星学习通**，已移除中国大学 MOOC 以及暂未适配的考试/成绩/学分视图
- **功能页**（极简 3 个一级入口，分别进入独立二级页面）
  - **饮水机**（独立二级页，慧生活798）：
    - 饮水余额卡片与充值入口
    - 独立统计窗口：**今日喝水（有水量字段按 mL/L，否则按接水次数）/ 今日花费 / 当月花费**
    - **我的饮水机**直接展开显示，支持手动输码与扫码添加（已移除 NFC 与积分任务）
    - **消费记录**置于页面底部（首次加载自动补拉当月记录）
  - **取快递**（独立二级页）：
    - 通过系统「通知使用权」自动提取短信、微信推送及菜鸟、拼多多、淘宝、京东、抖音、顺丰、丰巢、极兔、中通、申通、圆通、韵达、邮政/EMS、唯品会、快手等 App 到站通知中的取件码
    - 支持拼多多 / 菜鸟身份码快捷跳转与手动粘贴取件短信
  - **U净洗衣**（独立二级页，移植自 `JasonBeam/campus-daily`）：
    - 手机号短信验证码登录与账号管理（`phoenix.ujing.online`）
    - 扫码添加 / 手动输码保存常用洗衣机（兼容 `q.ujing.com.cn` 与 `app.littleswan.com/u_download.html?type=Ujing&...` 格式）
    - 查看空闲 / 洗衣中 / 已被预约 / 故障 / 离线状态及洗涤程序与价格
    - 支持预约下单、支付宝收银台跳转（`openAlipayUrl` / `payAlipay`）、本人订单倒计时、取消未付款单、联网机型立刻启动（试用）与 7 天内历史订单
    - 保留一键打开官方 U净 App 兜底（`com.midea.vm.washer`）
- **GitHub 在线更新（国内代理直连）**
  - 默认**每天自动检查一次**仓库 `main` 分支的 `version.json`（也可在「我的 → 检查更新」改为每次打开 / 每周一次 / 手动检查）
  - 内置多条代理线路自动故障转移：`gh-proxy.com` → `ghproxy.net` → `github.akams.cn` → `jsDelivr CDN`（清单兜底）→ GitHub 直连，支持在设置中填写自定义代理前缀
  - APK 内走原生 `HttpURLConnection` 检查清单与下载安装包（绕开 WebView CORS 限制，支持跨协议重定向与 HTML 错误页拦截），下载后自动校验 SHA-256 并拉起系统安装器
- **外观配色与精简界面**
  - 外观设置精简为预设配色与 7 项自定义颜色（移除冗余布局/显示/高级 CSS 配置）
  - 底栏 4 个主导航：**课表 / 学习 / 功能 / 我的**
  - 账号管理仅保留实际使用的账号：**教务系统 / 校外 WebVPN / 学习通 / 慧生活 · 设备 / U净洗衣**
  - 延迟刷新功能页摘要，避免切换底栏卡顿

### 已精简移除的郑航 / 冗余功能

- 远程统计、反馈、配对、日历托管等原项目后端服务（`hobson.cc` / `dpdns.org` / `wiki.zua.fan` / `zua.edu.cn`）
- 完美校园、笑联洗衣、场地预约、校园门户、财务处、校园公告、学校应用、Wiki、课表分享、空教室查询、空调电量/宿舍电费入口、接水积分与 NFC 碰一碰、中国大学 MOOC、学习页考试/成绩/学分视图、问题反馈与说明入口、外观高级 CSS/布局配置

---

## 目录结构

```text
nanshitong/
├── android/
│   ├── AndroidManifest.xml
│   ├── build_apk.py                  # 轻量命令行打包（aapt2 → javac → d8 → zipalign → apksigner）
│   ├── res/
│   │   ├── xml/network_security_config.xml
│   │   ├── xml/shortcuts.xml
│   │   └── values/strings.xml
│   └── src/com/nynu/nanshitong/      # 42 个 Java 源码文件
├── web/
│   ├── nynu_adapter.js               # 南阳师范学院青果教务适配层
│   ├── ujing.js                      # U净洗衣客户端与订单安全状态机（MIT: JasonBeam）
│   ├── native.js                     # 原生桥接（学习通 / 慧生活798）
│   ├── custom.js                     # 外观与版块布局配置
│   ├── app.js / app.css / index.html # 界面与业务逻辑
│   └── qrcode.js / jsqr.js
├── version.json
├── LICENSE                           # MIT License
└── README.md
```

---

## 本地构建 APK

本工程无需 Gradle / Android Studio，`android/build_apk.py` 会自动调用本机 JDK 与 Android SDK（可用 `NST_SDK` / `ANDROID_HOME` 指定）：

1. 首次构建需自行生成签名 Keystore 放到 `android/keystore/nanshitong.keystore`（已加入 `.gitignore`，**切勿提交到仓库**，请自行妥善备份，以便后续覆盖升级）。
2. 执行构建（离线可加 `--no-minify`）：

```powershell
python android\build_apk.py --clean --no-minify
```

构建产物位于 `android/dist/nanshitong-<version>.apk`，脚本会自动校验版本一致性、APK 签名（v1/v2/v3）并更新 `version.json`。

---

## 发布在线更新流程

1. 同步递增 `web/app.js`（`APP_VERSION` / `APP_CODE`）、`MainActivity.java`（`UA_TAG`）、`web/ujing.js`、`android/build_apk.py`（`VERSION_NAME` / `VERSION_CODE`）与 `version.json`（更新 `notes`）。
2. 执行 `python android\build_apk.py --clean --no-minify`，脚本会自动更新 `version.json` 中的 `size`、`sha256` 及 GitHub Release / 代理下载地址。
3. 在 GitHub 仓库的 **Releases** 中创建对应标签 `v<version>` 并上传 `android/dist/nanshitong-<version>.apk`，然后将代码与 `version.json` 推送到 `main`。

## 后续计划

- 按需适配教务成绩查询、考试安排等只读接口

---

## 安全与隐私声明

- 本项目为非官方个人学习与校园效率工具，不代表南阳师范学院、慧生活798 或美的 U净。
- 所有账号密码、Cookie、令牌均仅保存在本机，不会上传到任何第三方服务器；仓库内不含任何真实学号、姓名、抓包样本或签名密钥。
- 涉及接水扣费、洗衣预约下单与付款的操作均需用户手动确认，费用与订单状态以官方平台及支付宝记录为准。

---

## 开源致谢

- [Marchematics/hangyuantong](https://github.com/Marchematics/hangyuantong)（原作者 `@hobson2233`，MIT License）
- [JasonBeam/campus-daily](https://github.com/JasonBeam/campus-daily)（原作者 `JasonBeam`，MIT License）
- [jsQR](https://github.com/cozmo/jsQR)（Apache-2.0）

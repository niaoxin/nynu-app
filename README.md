# 南师通（Android）

面向**南阳师范学院（NYNU）**的统一校园 Android 客户端工程骨架。
本项目基于开源项目 **[航院通（hangyuantong）](https://github.com/Marchematics/hangyuantong)**（原作者 `@hobson2233`，MIT License）改造，完整保留原作者版权与许可声明，见 [LICENSE](LICENSE)。

> 本目录只包含 Android 端工程与共享前端（`android/` + `web/`），参考原仓库 `../hangyuantong` 保持只读未改。

---

## 一、已完成改造

- **品牌与包名迁移**
  - 应用名：`南师通`
  - 包名：`com.nynu.nanshitong`（含 `ApkProvider` / `ShareProvider` / `RemindReceiver` / `WidgetTick` 全部 authority 与 action）
  - 自定义 URL Scheme：`nst://`
  - 版本归零：`0.1.0`（`code = 1`，`channel = stable`）
- **网络安全与第三方应用白名单**
  - `android/res/xml/network_security_config.xml`：明文 HTTP 仅放开 `nynu.edu.cn`、`chaoxing.com`、`chaoxing.cn`、`ilife798.com`、`icourse163.org`、`localhost`、`127.0.0.1`
  - 保留通用第三方服务：**超星学习通**、**慧生活798**、**中国大学 MOOC**、**钉钉通用版**（`com.alibaba.android.rimet` / `com.alibaba.work.android`）
  - 新增可见性白名单：**今日校园**（`com.wisedu.cpdaily`）、**微信**（`com.tencent.mm`，用于宿舍电费查询/充值小程序）
  - 移除郑航定制包：`com.alibaba.android.rimet.zzhy`、`weiyouyuan.com.cn`（郑航体育）
- **切断原项目远程服务与郑航接口**
  - 已清空 `hobson.cc` / `dpdns.org` / `wiki.zua.fan` / `zua.edu.cn` 全部活动请求地址（统计、反馈、更新、配对、日历托管均默认禁用）
  - 郑航财务处（`/api/cw/*`）改为提示前往**南阳师范学院电费微信小程序**
  - 郑航门户与学工（`/api/portal/*`、`/api/school/*`）已拦截，不再请求郑航接口
- **新增南阳师范学院适配层**：`web/nynu_adapter.js`
  - 青果教务系统（KINGOSOFT，`G_SCHOOL_CODE = 10481`，编码 `GBK`）：`http://nysyjw.nynu.edu.cn/nysfjw`
  - 统一身份认证入口：`https://authserver.nynu.edu.cn/authserver/login?service=http%3A%2F%2Fnysyjw.nynu.edu.cn%2Fnysfjw%2Fcaslogin%3Floflag%3D12`
  - **已实测适配个人课表**：`student/xkjg.wdkb.jsp?menucode=S20301` → `student/wsxk.xskcb10319.jsp?params=<BASE64>`（支持单双周、非连续周、同格多课、跨天同课合并及个人信息解析）
  - **已修复 `NativeBridge.java` 响应编码**：自动识别 HTTP 响应头与 HTML `<meta>` 中的 `GBK` / `GB2312` / `GB18030`，避免青果教务中文乱码
  - **已预留 WebVPN 配置**：通过 `NynuAdapter.saveConfig({ webvpnBase, useWebvpn })` 或 `/api/nynu/config` 持久化在本地（当前默认校园网直连）
  - 公告域白名单仅允许 `*.nynu.edu.cn`（`www.nynu.edu.cn`、`www2.nynu.edu.cn/xzbm/jwch/`）
  - 尚未适配的教务接口（成绩、考试、空闲教室、公告正文）均如实返回 `kind: 'need_capture'`，不会伪造空数据

---

## 二、目录结构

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
│   ├── nynu_adapter.js               # 南阳师范学院（青果教务 + WebVPN）适配层
│   ├── native.js                     # 原生桥接（保留学习通 / MOOC / 慧生活798）
│   ├── app.js / app.css / index.html # 界面与业务逻辑
│   ├── custom.js / stats.js
│   └── manifest.webmanifest
├── version.json
├── LICENSE                           # MIT License (Copyright (c) 2026 Hobson)
└── README.md
```

---

## 三、下一步：继续补齐剩余模块

已完成**个人课表**真实接口适配。后续如需继续补齐以下模块，可在教务系统内保存脱敏页面（**不要包含真实学号、密码、Cookie、Token**）：

1. **成绩查询**（已确认入口：`student/xscj.chjfb.jsp`）
2. **考试安排**与**空闲教室查询**
3. **校内通知公告**（`cms/SchoolNotice.jsp`、`www.nynu.edu.cn`、`www2.nynu.edu.cn/xzbm/jwch/`）
4. **校外 WebVPN 接入**（后续如需校外流量使用再启用）

---

## 四、APK 打包说明

本工程沿用原项目的轻量打包脚本，无需 Gradle / Android Studio。`android/build_apk.py` 会自动查找本机 JDK 与 Android SDK（也可用 `NST_SDK` / `ANDROID_HOME` 指定）：

1. 首次构建需自行生成签名 Keystore 放到 `android/keystore/nanshitong.keystore`（该目录已加入 `.gitignore`，**切勿提交到仓库**，并请自行备份，口令可通过 `NST_KS_PASS` 指定）。
2. 运行（离线构建可加 `--no-minify`）：

```powershell
python android\build_apk.py --clean --no-minify
```

---

## 五、开源致谢

本项目基于 [Marchematics/hangyuantong](https://github.com/Marchematics/hangyuantong)（原作者 `@hobson2233`）的 MIT 开源代码构建，相关版权归原作者所有。

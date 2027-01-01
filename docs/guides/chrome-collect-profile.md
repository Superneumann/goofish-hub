# 原生 Chrome 采集档案（`collect_1`）隔离与防 WebRTC 泄露交接文档

> **文档定位**：适用于 1–3 个号轻运营阶段，用原生 Chrome 独立档案替代指纹浏览器，完成「一窗口一独立蜂窝出口 + 堵死 WebRTC 侧漏家宽 IP」的标准配置与验收。
>
> **关联文档**：`code_artifact.md`（v3.0 零依赖 Node.js 总纲）、`probe-daemon.mjs`（双端探活守护脚本）。

## 一、为什么用原生 Chrome + 必加 WebRTC 限制参数

1. **原生指纹最自然**：1–3 个号阶段不需要指纹浏览器，避免篡改 Canvas/WebGL 参数反而触发闲鱼 `x5sec` / `RGV587` 风控。

2. **为什么必须堵 WebRTC**：`--proxy-server="http://127.0.0.1:18080"` 只接管 HTTP/HTTPS 流量，但 Chrome 内置的 WebRTC 默认走 UDP 通道，可能绕开 HTTP 代理直接暴露你电脑真实的**家宽公网 IP**，导致采集小号与家宽卖家主号（`Ydisks` / `publish_1`）产生关联。

3. **解决方式**：在启动参数中加入 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`，强制禁止 Chrome 发送不走代理的 UDP 流量。

## 二、标准启动命令（Windows 快捷方式）

### 1. 前置准备：建立旧安卓手机蜂窝代理通道

1. 旧安卓手机**关闭 Wi-Fi**，仅保留 4G/5G 蜂窝数据（**严禁**让主力机连手机热点，也**不要**开启 USB 网络共享，防止劫持电脑默认网关）。

2. 手机开启「USB 调试」并用数据线连接 Windows 电脑，启动轻量 HTTP 代理 App（如 Every Proxy，监听端口 `8080`）。

3. 在 Windows 终端执行端口转发：

   ```
   adb forward tcp:18080 tcp:8080
   
   ```

### 2. 创建 `collect_1` 专用桌面快捷方式

在桌面新建 Chrome 快捷方式，右键 **属性 → 目标（Target）**，替换为以下完整命令（按你本机 Chrome 安装路径和磁盘路径微调）：

```
"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="D:\xy-profile-collect-1" --proxy-server="http://127.0.0.1:18080" --proxy-bypass-list="127.0.0.1;localhost" --force-webrtc-ip-handling-policy=disable_non_proxied_udp --no-first-run --no-default-browser-check

```

### 3. 参数作用说明

| 启动参数 | 作用与防坑说明 | 
| ----- | ----- | 
| `--user-data-dir="D:\xy-profile-collect-1"` | 独立档案目录，与家宽主号的 Cookie、缓存、localStorage、扩展完全物理隔离 | 
| `--proxy-server="http://127.0.0.1:18080"` | 强制该窗口全部 HTTP/HTTPS 流量经 `adb forward` 走手机蜂窝出口 | 
| `--proxy-bypass-list="127.0.0.1;localhost"` | 本地回环不走代理，保证扩展能直连本机 Node.js Hub（`127.0.0.1:18780`） | 
| `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` | **核心防泄露**：禁止非代理 UDP，彻底堵死 WebRTC 侧漏本机家宽 IP | 
| `--no-first-run --no-default-browser-check` | 跳过首次启动引导与默认浏览器弹窗，减少干扰 | 

## 三、上线前 2 分钟自检清单（3 项全过再登录小号）

| 序号 | 验收项 | 操作步骤 | 合格标准 | 
| ----- | ----- | ----- | ----- | 
| **1** | **HTTP 出口隔离** | 在 `collect_1` 与家宽默认 Chrome 中分别打开 `http://myip.ipip.net` | 两个窗口显示的公网 IP 完全不同，`collect_1` 为运营商蜂窝 IP | 
| **2** | **WebRTC 防泄露** | 在 `collect_1` 打开 `https://browserleaks.com/webrtc` | 页面中 **Public IP / Local IP** 均不出现你的家宽公网 IP 与真实局域网 IP | 
| **3** | **断代 `fail-closed`** | 临时关闭手机上的代理 App，刷新 `collect_1` 里的网页 | 页面直接报 `ERR_PROXY_CONNECTION_FAILED`，**绝不自动回落家宽直连** | 

## 四、日常运维红线与扩展时机

* **绝不混登**：`collect_1` 只登采集小号并加载 `extension-worker/`，绝不登录 `Ydisks` / `publish_1` 卖家主号。

* **不频繁切 IP**：蜂窝 CGNAT 环境下，切勿频繁开关手机飞行模式强刷 IP，保持稳定连接即可。

* **双端探活同步开**：正式开启采集前同步启动 `node hub/probe-daemon.mjs`，确保代理异常断开时 Hub 能在 5 分钟 TTL 内自动拒派。

* **何时升级指纹浏览器**：当前 1–3 个号无需引入；未来同机扩到 **5 个以上账号矩阵运营**或观察到跨号设备级关联限流时，再引入指纹浏览器（且仍须严格遵守「一窗口一独立蜂窝/住宅代理出口」）。
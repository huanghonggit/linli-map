# 邻里地图（长辈版 · v2.3.0）

面向老年人日常出行与出门前“先认一遍路”的实景导航应用：融合 **Blender 4.2 方圆 5 公里写实 3D 街景模型**、**2D 建筑平面档案**、**沿街实体 3D 商铺与门牌** 及 **极简防迷路语音伴走导航**，让长辈在手机上就能顺着熟悉的马路、楼栋与店铺招牌安心认路。

家、常去地点、门面照片和字号默认保存在本机浏览器，无需注册即可使用；登录账号后支持跨 Web 与安卓 App 云端同步。

## v2.3.0 核心升级：长辈 3D 实景空间步行导航

以“**少操作、大画面、防走反、看懂实景地标**”为目标，全面重构 3D 第一人称步行导航体验：

- **一键直达常用地 + 说话找地方**：点击底部 **「选点带路」**，顶部直接提供绿色主按钮 **「一键带路回家」**（优先导航至已设定的家，未设定时默认带路回 **瑞和苑·东门**）及按实时距离自动排序的四宫格（**最近药房 / 最近超市 / 最近公交 / 居委·医疗**），点一下立即铺设地面绿色导航箭头并语音播报；搜索框内置 **「说话找」** 语音识别，直接说“回家”或店名/楼栋号即可发起带路。
- **真人实走 GPS 跟随 + 偏航自动重算 + 循迹转向辅助**：工具箱与选点面板双入口支持 **「实走跟定位」**（基于 WGS-84 实时 GPS 轨迹平滑同步 3D 场景位置与朝向），偏离路线超过 38 米自动重算新路径（8 秒节流防抖）并语音提醒；在家按住 **「按住往前走」** 预演路线时，距路线 20 米内自动开启柔和循迹转向辅助，顺弯道自然前行不撞墙。
- **3D 空间防走反强引导**：
  - 路面铺设流动发光绿色箭头地毯 + 实体 3D 悬浮指引箭头 + 路口高对比度 3D 转向牌（含距离与路名）；
  - 终点竖立 **32 米高空半透明光柱**，隔着楼体和行道树也能远距锁定目标方向；
  - 朝向偏离路线 `≥ 38°` 时，屏幕左/右边缘或下方自动浮现高对比度 **「← 往左转对准箭头 / 往右转对准箭头 → / 路线在身后 · 点此转身」** 按钮，点一下画面立即回正；
  - 顶部导航横幅内嵌实时进度条，一键切换 **「看全路」**（22 米低空俯瞰整条绿色箭头路径）与 **「语音开 / 静音」**。
- **真实店招颜色地标陪走语音**：联动 268 家 3D 沿街商铺的真实门头色板（红/绿/蓝/暖黄招牌），自动播报如“前方 35 米向右转进瑞安路，路口旁认准绿招牌「益丰大药房」”；长直路每走约 90 米自动轻声安抚播报剩余距离与慢步耗时。
- **手机端大视口克制布局**：`390×844` 手机竖屏默认保持 **`80.6%`（`680px`）无遮挡 3D 街景可视区**，低频视角/光影/2D 小地图/VR 分屏收纳于 **「工具箱」**，支持随时点开 2D 建筑平面图与实拍对照卡片。

## 瑞和苑东门 5 公里 Blender 4.2 实景建模与 PBR 渲染（v4.0.0）

以 **上海浦东瑞和苑东门（周东南路）** 为中心、方圆 **5 公里（5×5 共 25 块 `2km×2km` glTF 2.0 `.glb`）** 的真实道路与沿街实景模型（总计 **`3,487,082` 三角面 / `358.86 MB`**，单块最大 `32.89 MB`，桌面实测 **`60 FPS`**）：

- **10 槽位高清 PBR 街景图集与无黑纹细骨料路面**：严格遵循 sRGB BaseColor 与 Linear Normal/Roughness 分离规范，禁用 `KHR_materials_transmission`；路面采用哑光细骨料沥青法线/粗糙度（`pbr_asphalt_v4`），主次干道交叉口自动识别并生成定向斑马线与停止线，为 `周建路` 等商铺支路补齐双侧纯灰石砖人行道。
- **浦东实景建筑与 268 家实体 3D 沿街商铺**：
  - 住宅楼宇按实拍校准暖米黄 1–5 层 + 浅灰白 6 层立面，窗户升级为带窗帘/防盗网的天空反光蓝灰玻璃（`roughness=0.10`），配备实体 3D 阳台/檐口挑板、1F 单元入户防盗门及 **Band 9 瓦片坡屋顶**（彻底消除卫星树影污斑）；
  - 268 家真实沿街商铺自动建模（`179` 家精准吸附贴合临街楼体底商），具备无竖纹平滑墙面、室内暖光橱窗与卷帘门盒、齐平门前铺装台阶及受光 3D 中文门头招牌（傍晚自动增强自发光）；
  - 配套 2D 建筑平面图档案（`plan2d.json.gz` 含 3,900+ 栋楼层/用途/轮廓数据、`eastgate_2d_plan.svg` 与 `docs/SPEC_RUIHE_5KM.md`）。
- **上海林荫街景、天空雾效与全场景软阴影**：
  - 高大 `8.6–10.2m` 上海香樟行道树（512px 多层叶簇、32 交叉面片、自然灰褐树皮与低亮刷白，56,260 处齐平树池）与 **75,851 处自然灌木/球形灌木** GPU 实例化渲染；
  - 弯臂镀锌路灯、核心区三横杆银灰护栏、定向悬臂红绿灯（带遮光罩）、五灶港桥与 S32 高架桥体；
  - 95 米内 `SatGround` 地表实时程序合成草叶与广场石砖微细节；上海湿润阴晴天空与 150 米柔和空气透视；`1024×1024` 双 Pass 深度图实现 **建筑 + 香樟树冠** 4 采样软阴影（PCF）。

### 重建瑞和苑 5km Blender 实景流水线

```powershell
# 1. 准备 5km 道路/水系/建筑走廊与高精卫星正射贴图
python tools/model/prepare_ruihe_5km_corridors.py
# 2. 融合 2D 建筑平面档案（楼层、屋顶、底商、平面轮廓）与总图
python tools/model/enrich_5km_building_plans.py
# 3. 切分 5x5 空间分块数据
python tools/model/slice_ruihe_5km_chunks.py
# 4. 使用 Blender 4.2 LTS 后台构建 25 块 PBR .glb 与校验渲染图
blender --background --factory-startup --python tools/model/blender_build_ruihe_5km.py
```

## 第一次使用

1. **直达瑞和苑 5km 3D 实景导航**：局域网/公网访问 `/?map=ruiheyuan&radius=5&vr=1` 即可直接站在瑞和苑东门（周东南路）进入 3D 实景；底部点 **「选点带路」** 即可一键回家或去附近药房、超市、公交站。
2. **自定义中心点与范围**：在二维/三维卫星地图页点 **设置中心**，可搜索城市/地标、使用当前位置或在地图上点选；支持切换 **1、3、5 或 10 公里** 范围与九宫格分区放大。
3. **给地点配门面照**：打开 **常去地点 → 添加常去地点**，选位置并拍一张门口照片，方便长辈对照实物认路。

## 街区三维模型与 10 公里离线真实空间（v2.0 – v2.2）

- **多城三维预设区**：支持 **浦东瑞和苑（5/8/10 公里）**、**杭州西湖湖滨**、**天津站**、**上海人民广场** 四个区域；支持 **晴日 / 暖阳 / 傍晚 / 柔和** 光影切换、楼体开/纯航拍切换与低空巡街。
- **开源高精多源数据融合**（`tools/model/build_immersive_10km.py`）：融合 **Overture Maps**（`--overture`）、**OpenStreetMap PBF**、**Esri World Imagery / Wayback**、**GEDTM30 / Copernicus GLO-90** 高程与 **CNBH-10m** 楼高补全。
- **用户自选离线下载**：空间包通过 `/api/offline-packs` 发布，长辈可按需 **下载到本机离线使用**（Cache API 持久化 + 6 并发断点续传）、**先在线流式体验** 或随时 **一键清理空间**。
- **AR 实景相机指路**：调用手机后置摄像头与罗盘/陀螺仪，在真实画面叠加 3D 导航箭头与路口地标铭牌（无摄像头设备自动降级为可拖动模拟实景模式）。

```powershell
# 构建单个或全部 4 个区域的 10 公里基础离线空间包
python tools/model/build_immersive_10km.py hangzhou ruiheyuan shanghai tianjin
```

## 用户系统与管理员后台

项目内置基于 Node.js 22 原生 SQLite（WAL）的全栈后端服务（`server/`）：

- **普通用户**：用户名/手机号注册登录（`scrypt` 随机盐哈希 + HS256 JWT），跨 Web 与安卓 App 同步「我的家」「我的中心点」「常去地点（含门面照）」「大字/语音偏好」，离线依然可用。
- **管理员控制台**：提供资产监控、用户 RBAC 管理、社区公共地标发布（支持 GCJ-02 纠偏与实拍图上传）、首页语音公告、在线配置高清影像源/默认光影/Cesium Token 与操作审计日志。
- **初始管理员**：默认账号 `admin`，初始密码 `Admin@123456`（生产环境建议通过环境变量 `LINLI_ADMIN_USERNAME` / `LINLI_ADMIN_PASSWORD` 覆盖，或首次登录后立即修改）。

## 安卓 App 构建与局域网手机访问

项目集成 **Capacitor 8** 原生安卓工程（`android/`），内置硬件加速 WebGL 2、原生高精度定位与持久化登录：

1. 启动全栈生产服务（监听 `0.0.0.0:8787`，启动后终端打印本机局域网 IP）：
   ```powershell
   npm run build
   npm run start
   ```
   同 Wi-Fi 下手机浏览器可直接打开 `http://<局域网IP>:8787/?map=ruiheyuan&radius=5&vr=1` 体验 3D 实景导航。
2. 同步前端产物并打包安卓 APK：
   ```powershell
   npm run android:sync
   npm run android:apk
   # 或使用 Docker 免装 SDK 构建：
   docker build -f android/Dockerfile.build -t linli-android-builder .
   docker run --rm -v "${PWD}/releases:/out" linli-android-builder
   ```

## 在本机运行与回归验证

```powershell
npm ci

# 开发模式（前端 Vite + 后端 API 分终端运行）
npm run api
npm run dev

# 生产单进程全栈模式（静态产物 + API 一体监听 8787）
npm run build
npm run start

# 31 项单元、Blender 资产与后端 API 自动化测试
npm test
```

Playwright 真实浏览器多视角与移动端视口审计（需 Python Playwright + Chromium）：

```powershell
# 完整 3D PBR、60 FPS 性能、390x844 手机无重叠视口与像素差分审计
python tests/audit_3d_evidence.py
# 其他端到端回归套件
python tests/browser_smoke.py http://127.0.0.1:8787
python tests/auth_admin_browser.py http://127.0.0.1:8787
python tests/immersive_vr_ar_browser.py http://127.0.0.1:8787
```

## 服务器上的隔离部署

公网版使用独立 Docker 容器和网络，HTTPS 入口在 443 端口，Caddy 自动签发和续期证书。在服务器上查看运行状态：

```sh
cd /opt/linli-map/current/deploy
docker compose --env-file site.env -f compose.yaml -f compose.https.yaml ps
```

## 影像、地形与坐标系

| 内容 | 本项目的用法 |
| --- | --- |
| 三维卫星与高程 | Cesium 叠加 Esri World Imagery 与真实地形高程，设备不支持 WebGL 2 时自动切 Leaflet 平面卫星图。 |
| 坐标系规范 | 全站离线 3D 空间包（含 `ruiheyuan-10km` 与 Blender 5km 模型）、Esri 影像与 `fromGPS` 均统一采用 **WGS-84**；`src/geo.js` 同时提供亚分米级 `WGS-84 ↔ GCJ-02` 双向纠偏用于高德底图与社区地标导入。 |
| 路径规划 | 3D 实景空间内建基于本地 OSM 路网的即时离线步行规划（Dijkstra），主地图同步支持 FOSSGIS OSRM 步行/骑行规划与偏航重算。 |
| 定位与权限 | 浏览器实时定位（`Geolocation API`）与语音搜地（`SpeechRecognition`）受设备权限及安全上下文（HTTPS / localhost）约束，无权限或室内弱信号下自动降级为手动/模拟巡航，不阻断认路。 |

默认图层与可选城市模型参考 [God’s Eye View](https://github.com/bilawalsidhu/gods-eye-view)。[FOSSGIS 路由服务说明](https://routing.openstreetmap.de/about.html) · [浏览器定位说明](https://developer.mozilla.org/zh-CN/docs/Web/API/Geolocation_API)

## 资料署名

- 卫星影像来自 Esri World Imagery 及各地影像贡献者；西湖随附底图取自 **Sentinel‑2 cloudless 2016 by EOX**（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。
- 西湖高程采样自 [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)，全球底图使用 Natural Earth。
- 道路、水系、建筑与地点数据 © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)（ODbL 许可）。
- 西湖历史地标照片分别遵循原作者 CC BY-SA 4.0 / CC BY 3.0 许可；界面字体采用 Atkinson Hyperlegible Next 与 Noto Sans SC（OFL 授权文本见 `public/fonts`）。

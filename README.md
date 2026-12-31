# 开福食探 · KAIFU FOOD ATLAS

以长沙开福区「湖南省低空经济发展集团有限公司」（东风路 360 号，`28.223247, 112.993393`）为圆心，把 4 公里内值得一吃的 70 家门店标在地图上；每一家都能点开写食评，记录堂食或外卖、评分、菜品、人均、标签、具体感受，并自动记下评价时间。

- 在线站点（GitHub Pages）：<https://sxs159733.github.io/kaifu-food-atlas/>
- 同款备用入口（WorkBuddy 托管，国内访问更快，与 GitHub 版共用同一份云端数据）：<https://kaifu-food-map.app.workbuddy.host/?sharecode=6NWIBFX6EJ>

## 功能

- **觅食地图**：高德瓦片底图 + Leaflet，70 家门店按 7 个品类着色打点；起点用脉冲标记标出，红色虚线圈是 4 公里觅食半径；带聚合、缩放与「回到起点」定位。
- **筛选与搜索**：按品类（湘菜 / 粉面小吃 / 烧烤夜宵 / 火锅 / 异国·快餐 / 咖啡·轻食 / 外卖专营）、服务方式（堂食 / 外卖）、打卡状态筛选；支持按距离、评分、最近打卡、店名排序；搜索覆盖店名、街区、地址、品类、食评内容与菜品。
- **门店详情**：距离、地址、服务标签、一句话简介、评分分布、食评列表；一键复制地址、跳转高德地图导航。
- **写食评**：堂食 / 外卖单选，1–5 星评分，菜品、人均、口味标签（最多 6 个）、500 字感受；支持编辑与删除。
- **评价时间**：每条食评都会显示相对时间与完整时间（如 `2026-12-31 12:32`），列表卡片和地图标记也会显示「已评」角标与评分。
- **食评手账**：食评总数、已打卡门店数、平均分与星级分布、堂食 / 外卖占比、累计人均花费、时间线、口味分布与品类偏好，可导出带 BOM 的 CSV。
- **响应式**：桌面端左侧筛选 + 右侧地图 + 详情抽屉；窄屏自动改为地图在上、列表在下，详情变为底部抽屉。

## 目录结构

```
index.html              单页入口（地图视图 + 食评手账 + 各类弹窗）
styles.css              全部样式（暖色编辑风）
app.js                  交互与云端逻辑（原生 JS，无构建步骤）
data.js                 70 家门店数据集（window.FOOD_DATA）
bridge.html             数据中转页（部署在 WorkBuddy 保留域名上，供 GitHub Pages 版跨域读写食评）
assets/favicon.svg      站点图标
assets/vendor/          Leaflet 1.9.4、Leaflet.markercluster 1.5.3（本地化，不依赖 CDN）
```

## 数据说明

- 门店来自腾讯地图周边搜索（多中心点网格覆盖 + 人工去重），按门店坐标与起点的**直线距离**筛选，全部 ≤ 4000 米；最近 67 米（三喜汤包），最远 3685 米。
- 品类数量：湘菜 20、粉面小吃 14、烧烤夜宵 8、火锅 6、异国·快餐 10、咖啡·轻食 5、外卖专营 7。
- 坐标系为 GCJ-02（与高德底图一致）；「堂食 / 外卖」按门店类型与地图标注整理，属于尽力核对，个别门店可能随时间调整，以到店或平台实际为准。

### 增删门店

直接编辑 `data.js` 里的 `places` 数组即可，字段：

```js
{ id: "p71", name: "店名", category: "hunan", lat: 28.22, lng: 112.99,
  distance: 123, area: "东风路", address: "开福区……",
  services: ["dinein", "delivery"], blurb: "一句话简介" }
```

`category` 取值：`hunan` `snacks` `grill` `hotpot` `global` `cafe` `delivery`。

## 食评是怎么存下来的

- 食评存放在 WorkBuddy 云服务（平台托管的 PostgreSQL / PostgREST）的 `public.food_reviews` 表，匿名可读，写入只开放给三个 `SECURITY DEFINER` 函数：`create_food_review`、`update_food_review`、`delete_food_review`，函数内部校验站主口令；另有 `verify_food_passcode` 用于前端校验口令。
- 云服务只接受来源为保留域名 `https://kaifu-food-map.app.workbuddy.host` 的请求，因此 **GitHub Pages 版**会在页面里放一个隐藏 iframe 加载 `bridge.html`，通过 `postMessage` 让中转页代为读写；`bridge.html` 只回应 GitHub Pages 与本地调试来源，只放行「读取食评」和上述四个 RPC。
- **站主口令**只在发布 / 编辑 / 删除食评时要求输入，验证通过后记在当前浏览器的 `localStorage`，右上角可随时锁定切回只读模式。页面与仓库中都不包含口令明文（口令写在云端函数的校验条件里）。
- 这是一套轻量的「口令 + 匿名只读」方案，适合个人记录与小范围分享，不等同于正式的用户登录鉴权；如需多人协作或防止刷评，建议接入真实账号体系。

## 本地预览

```bash
python -m http.server 8765 --bind 127.0.0.1
# 打开 http://127.0.0.1:8765/
```

纯静态页面，不需要安装依赖或打包。本地调试时同样经由 `bridge.html` 连接云端。

## 重新发布

- **GitHub Pages**：推送到 `main` 分支后，`.github/workflows/pages.yml` 会自动构建并部署；也可在仓库 Settings → Pages 中将 Source 设为 GitHub Actions。
- **WorkBuddy 托管入口**：在 WorkBuddy 里重新发布本目录即可；若分享码（`sharecode`）发生变化，同步更新 `app.js` 中 `PUBLIC_CONFIG.sharecode` 与 `bridge.html` 的 `ALLOWED_PARENTS`。

## 数据与地图版权

- 底图瓦片 © 高德地图；地图库 Leaflet（BSD-2-Clause）与 Leaflet.markercluster（MIT）。
- 门店信息来自公开地图 POI，仅用于个人觅食记录，到店前建议以商家最新信息为准。

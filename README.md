# jnyxjg · 模特资料管理

静态前端（HTML + 原生 JS）+ Supabase 云端数据库。可直接托管到 GitHub Pages，
地址形如 `https://jnyxjg.github.io`。

## 一、目录结构

```
jnyxjg/
├─ index.html        页面骨架（登录页 / 资料库 / 字段管理 / 账号管理 / 详情抽屉 / 编辑弹窗）
├─ style.css         全部样式（深墨青侧栏 + 浅色内容区，含移动端适配）
├─ app.js            业务逻辑（登录、增删改查、筛选、上传、实时同步、账号管理）
├─ config.js         Supabase 地址与 publishable key（公开密钥，可放在前端）
├─ supabase.js       supabase-js 2.45 本地副本，不依赖外部 CDN
├─ favicon.svg       站点图标
├─ schema.sql        建库脚本：表、RLS 策略、私有存储桶、实时发布、示例字段
└─ README.md
```

## 二、后端（Supabase）已经完成的部分

- 项目地址：`https://kwklzalpylqkpmqtxkxk.supabase.co`
- 数据表：`profiles`（账号与角色）、`models`（模特资料）、`model_photos`（照片路径）、
  `custom_fields`（自定义字段）、`audit_logs`（操作日志）
- 存储桶：`model-photos`、`model-reports`，**均为私有**，只能通过 2 小时有效的签名链接访问（前端自动缓存复用）
- 行级安全（RLS）：管理员可写、浏览者只读、未开通账号零访问；照片与报告同理
- 实时：`models`、`model_photos`、`custom_fields` 已加入 `supabase_realtime`，
  任一设备改动后其他设备自动刷新

重新建库（换项目时）只需把 `supabase/schema.sql` 整段贴进 SQL Editor 执行一次。

## 三、部署到 GitHub Pages

1. 注册 GitHub，**用户名用 `jnyxjg`**（这样地址才是 `https://jnyxjg.github.io`）
2. 新建仓库，仓库名同样填 `jnyxjg`，可见性选 Public，不要勾选初始化 README
3. 在本站目录里上传 `index.html`、`style.css`、`app.js`、`config.js`、`supabase.js`、`favicon.svg`、`schema.sql`、`README.md`（网页版 Add file → Upload files 一次全选拖进去 → Commit）
4. 仓库 → Settings → Pages → Source 选 `Deploy from a branch`，Branch 选 `main` + `/ (root)` → Save
5. 等 1～2 分钟，访问 `https://jnyxjg.github.io`

> 后续改代码：直接在 GitHub 网页编辑文件提交，Pages 会自动重新发布。

## 四、账号与权限

| 角色 | 权限 |
| --- | --- |
| 管理员 admin | 新增 / 编辑 / 删除资料，上传照片与报告，增删自定义字段，审批与停用账号，导出 CSV |
| 浏览者 viewer | 只能看列表、详情、照片，可用全部筛选与搜索；界面无编辑入口，直接调接口写入也会被数据库拒绝 |
| 未开通 pending | 登录后看不到任何数据，需管理员在「账号管理」里改成浏览者 |

- 新账号注册后默认是「未开通」，必须由管理员在「账号管理」里授权。
- 修改密码：登录后点左下角「修改密码」。
- 邮箱确认：Supabase 默认开启「Confirm email」，新注册用户需要点邮件里的确认链接
  （免费版内置邮件每小时有次数限制）。想省掉这一步：
  Dashboard → Authentication → Sign In / Providers → Email → 关闭 `Confirm email`。

## 五、常见问题

- **登录报 Invalid login credentials**：密码错，或账号还没邮箱确认（见上一节）。
- **登录后提示“还没有开通权限”**：让管理员在「账号管理」里把角色改成浏览者。
- **照片一直灰块**：系统会为每张照片自动生成 `.t.jpg` 缩略图（约 480px、20~40KB），列表和详情缩略条优先加载缩略图，只有详情大图用原图；旧照片由管理员登录后自动补齐。
- **筛选命中 0 条**：多个字段之间是「且」，点「清空全部筛选」重来。

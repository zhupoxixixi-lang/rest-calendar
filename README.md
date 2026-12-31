# 休班日历

标记自己的休息日，显示中国法定节假日和调休补班，支持点击日期液态融合动效。休息日默认只保存在使用者自己的设备上，不会上传。

网址：https://zhupoxixixi-lang.github.io/rest-calendar/

## 放到 iPhone 主屏幕

1. 用 Safari 打开网址。
2. 点分享按钮；没看到时先点「···」，再点「共享」。
3. 往下滑，点「添加到主屏幕」。
4. 打开「作为网页 App 打开」，点「添加」。
5. 联网时从桌面图标打开一次，之后断网也能使用。

Safari 和桌面图标里的标记互不相通，请先添加，再从桌面图标进入开始标记。

## 休息提醒（默认：零成本离线日历 `.ics`）

点休息日右边的铃铛，再点「添加到日历」，手机自带的「日历」会在前一晚 18:00 和 22:00（北京时间）提醒。完全免费、国内直连稳定且断网有效。每个休息日各加一次；取消休息后要自己在「日历」里删除。

提醒文件在 `r/`，目前生成到 2029-12-31。延长范围时运行下面的命令，并同步修改 `index.html` 里的 `REMINDER_LAST`：

```sh
python tools/make_reminders.py 2026-12-24 2029-12-31
```

## 备用：自动弹窗推送（Cloudflare Workers Web Push）

仓库内置了零依赖 Cloudflare Worker 定时推送后端（`worker/`）与前端 Web Push 支持（兼容 iOS 16.4+ 及 iOS 18.4+ Declarative Web Push，前一晚当地时间 18:00 / 22:00 自动弹窗）。

**默认状态**：在 `index.html` 的 `PUSH_API_DEFAULT` 为空时，顶部「开启提醒」按钮对普通用户自动隐藏，不影响国内用户使用 `.ics` 提醒。

如需在海外网络测试，或在绑定自定义域名后正式启用：
1. 生成 VAPID 密钥对：
   ```sh
   node worker/tools/generate-vapid.mjs
   ```
2. 登录 Cloudflare、创建 KV 并把 `id` 写入 `worker/wrangler.toml`：
   ```sh
   cd worker
   npx wrangler login
   npx wrangler kv namespace create SUBS
   ```
3. 写入密钥并部署 Worker：
   ```sh
   npx wrangler secret put VAPID_PUBLIC_KEY
   npx wrangler secret put VAPID_PRIVATE_JWK
   npx wrangler deploy
   ```
4. 启用前端入口（二选一）：
   - 仅本机测试：打开 `https://zhupoxixixi-lang.github.io/rest-calendar/?push=1`（或 `?push=https://你的Worker地址`）即可显示顶部「开启提醒」按钮；
   - 全体启用：把部署地址填进 `index.html` 的 `PUSH_API_DEFAULT` 并重新推送（国内直连需给 Worker 绑定自定义域名，因为 `*.workers.dev` 在中国大陆不可直连）。

本地自动化测试（验证 RFC 8291 加密、VAPID ES256 签名与定时调度）：
```sh
node --test worker/test/webpush.test.mjs
```

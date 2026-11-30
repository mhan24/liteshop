import { DeskHeading } from "@/components/admin/desk-heading";
import { redirect } from "next/navigation";
import { env } from "@/lib/env";
import { OperatorSettings } from "@/components/admin/operator-settings";
import { requireAdminPageSession } from "@/server/admin-auth";
import { getGatewayStatus, webhookPath } from "@/server/payments";
import { configVersion, getConfig, getSiteUrl } from "@/server/settings";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge, Input, Label } from "@/components/ui/input";
import { AdminForm } from "@/components/admin/admin-form";
import {
  changeCredentialsAction,
  saveLitepayAction,
  saveSiteSettingsAction,
  saveSmtpAction,
  saveTurnstileAction,
  sendTestEmailAction,
  saveTelegramAction,
  sendTestNotificationAction,
} from "@/actions/admin";

export const dynamic = "force-dynamic";

export default async function AdminSettingsPage() {
  const { csrf, role } = await requireAdminPageSession();
  if (role !== "owner") redirect(env.ADMIN_PATH);
  const [c, gateway, siteUrl] = await Promise.all([getConfig(), getGatewayStatus(), getSiteUrl()]);
  const webhookUrl = `${siteUrl}${webhookPath("litepay")}`;

  return (
    <div className="desk-page">
      <DeskHeading title="系统设置" />
      <nav aria-label="设置目录" className="desk-index">
        <a href="#site">站点</a><a href="#gateway">支付网关</a><a href="#mail">邮件</a>
        <a href="#verify">人机验证</a><a href="#alerts">运营通知</a><a href="#operators">运营账号</a><a href="#credentials">管理员凭据</a>
      </nav>

      <Card className="desk-panel desk-setting" id="site">
        <CardHeader>
          <CardTitle>站点</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminForm
            action={saveSiteSettingsAction} editVersion={configVersion(c, "site")}
            csrf={csrf}
            submitLabel="保存站点设置"
            className="grid gap-3 sm:grid-cols-2"
          >
            <div className="space-y-1.5">
              <Label htmlFor="s-name">站点名称</Label>
              <Input id="s-name" name="siteName" defaultValue={c.siteName} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="s-url">站点地址（用于规范链接与支付回调）</Label>
              <Input
                id="s-url"
                name="siteUrl"
                type="url"
                defaultValue={c.siteUrl}
                placeholder="https://shop.example.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="s-threshold">卡密低库存提醒阈值</Label>
              <Input
                id="s-threshold"
                name="threshold"
                type="number"
                min={0}
                defaultValue={c.lowStockThreshold}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="s-support">客服地址（可选）</Label>
              <Input
                id="s-support"
                name="supportUrl"
                type="url"
                defaultValue={c.supportUrl}
                placeholder="https://t.me/…"
              />
            </div>
            <p className="text-xs leading-5 text-muted sm:col-span-2">
              全站商品统一以美元（USD）计价，收银台按 USD 收款。
            </p>
          </AdminForm>
        </CardContent>
      </Card>

      <Card className="desk-panel desk-setting" id="gateway">
        <CardHeader>
          <CardTitle className="flex items-center gap-3">
            支付网关 · LitePay
            <Badge tone={gateway.ready ? "green" : "yellow"}>
              {gateway.driver === "mock" ? "模拟网关（开发）" : gateway.ready ? "已启用" : "未启用"}
            </Badge>
          </CardTitle>
          <CardDescription>
            兼容 BEpusdt 协议的收银台。接口令牌加密存储且不在页面回显，回调路径固定为{" "}
            <code className="font-mono text-xs">{webhookPath("litepay")}</code>。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <AdminForm action={saveLitepayAction} editVersion={configVersion(c, "litepay")} csrf={csrf} variant="outline" submitLabel="保存网关配置" className="grid max-w-xl gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="lp-api">网关地址（仅填协议、域名与端口）</Label>
              <Input
                id="lp-api"
                name="litepayApiBase"
                defaultValue={c.litepayApiBase}
                placeholder="https://pay.example.com"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="lp-token">接口令牌（在 LitePay 后台「接入」页获取）</Label>
              <Input
                id="lp-token"
                name="litepayToken"
                type="password"
                autoComplete="off"
                placeholder={gateway.hasToken ? "已保存，更换网关地址时请重填" : "未设置"}
              />
              <p className="text-xs text-muted">同一网关留空可沿用令牌，输入 __CLEAR__ 可清除。</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lp-timeout">订单有效期（秒，120–86400）</Label>
              <Input
                id="lp-timeout"
                name="litepayTimeout"
                type="number"
                min={120}
                max={86400}
                defaultValue={gateway.timeoutSeconds}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lp-currencies">收银台币种（可选）</Label>
              <Input
                id="lp-currencies"
                name="litepayCurrencies"
                defaultValue={c.litepayCurrencies}
                placeholder="USDT,USDC"
              />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="litepayReselect"
                defaultChecked={gateway.reselect}
                className="size-4"
              />
              允许买家在收银台重选平台与币种
            </label>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="litepayEnabled"
                defaultChecked={gateway.enabled}
                className="size-4"
              />
              启用网关（停用期间前台无法下单）
            </label>
            <p className="text-xs leading-5 text-muted sm:col-span-2">
              回调地址：<span className="data wrap-anywhere">{webhookUrl}</span>
              。请将此地址与本站地址一并填写到 LitePay 后台的商店设置中，并确保两端令牌一致。
            </p>
          </AdminForm>
        </CardContent>
      </Card>

      <Card className="desk-panel desk-setting" id="mail">
        <CardHeader>
          <CardTitle>邮件通知（SMTP）</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          <AdminForm
            action={saveSmtpAction} editVersion={configVersion(c, "smtp")}
            csrf={csrf}
            variant="outline" submitLabel="保存邮件设置"
            className="grid gap-3 sm:grid-cols-2"
          >
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="smtpEnabled"
                defaultChecked={c.smtpEnabled}
                className="size-4"
              />
              启用交付邮件（发卡后自动发送至买家邮箱）
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-host">SMTP 服务器</Label>
              <Input id="smtp-host" name="smtpHost" defaultValue={c.smtpHost} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-port">端口</Label>
              <Input id="smtp-port" name="smtpPort" type="number" defaultValue={c.smtpPort} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-user">用户名</Label>
              <Input id="smtp-user" name="smtpUser" defaultValue={c.smtpUser} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-pass">密码</Label>
              <Input
                id="smtp-pass"
                name="smtpPass"
                type="password"
                autoComplete="off"
                placeholder={c.smtpPassEnc ? "已保存，更换服务器或认证设置时请重填" : "未设置"}
              />
              <p className="text-xs text-muted">服务器、端口、TLS 和用户名均未变更时，留空可沿用密码。输入 __CLEAR__ 可清除。</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-from">发件人</Label>
              <Input
                id="smtp-from"
                name="smtpFrom"
                defaultValue={c.smtpFrom}
                placeholder="noreply@example.com"
              />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="smtpSecure"
                defaultChecked={c.smtpSecure}
                className="size-4"
              />
              使用隐式 TLS（通常为 465 端口）。关闭后，使用账号认证时须支持 STARTTLS。
            </label>
          </AdminForm>
          <AdminForm action={sendTestEmailAction} csrf={csrf} submitLabel="发送测试邮件" variant="outline" className="max-w-sm">
            <div className="space-y-1.5">
              <Label htmlFor="test-to">测试收件邮箱</Label>
              <Input id="test-to" name="testTo" type="email" required />
            </div>
          </AdminForm>
        </CardContent>
      </Card>

      <Card className="desk-panel desk-setting" id="verify">
        <CardHeader>
          <CardTitle>人机验证（Cloudflare Turnstile）</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminForm
            action={saveTurnstileAction} editVersion={configVersion(c, "turnstile")}
            csrf={csrf}
            variant="outline" submitLabel="保存人机验证设置"
            className="grid max-w-xl gap-3"
          >
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="tsEnabled"
                defaultChecked={c.turnstileEnabled}
                className="size-4"
              />
              启用人机验证（下单与订单查询需先完成验证）
            </label>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="ts-site">Site Key（公开，随页面下发）</Label>
              <Input
                id="ts-site"
                name="tsSiteKey"
                defaultValue={c.turnstileSiteKey}
                autoComplete="off"
                placeholder="0x…"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="ts-secret">Secret Key</Label>
              <Input
                id="ts-secret"
                name="tsSecretKey"
                type="password"
                autoComplete="off"
                placeholder={c.turnstileSecretEnc ? "已保存，同一 Site Key 可留空" : "未设置"}
              />
              <p className="text-xs text-muted">更换 Site Key 时请填写配对的新密钥，输入 __CLEAR__ 可清除。</p>
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                name="tsFallback"
                defaultChecked={c.turnstileFallback}
                className="size-4"
              />
              降级开关：验证组件加载失败时仍允许提交（由频率限制兜底）
            </label>
            <p className="text-xs leading-5 text-muted sm:col-span-2">
              在 Cloudflare 控制台创建 Turnstile Widget 后填入 Site Key 与 Secret Key，并将本站域名加入允许列表。
            </p>
          </AdminForm>
        </CardContent>
      </Card>

      <Card className="desk-panel desk-setting" id="alerts">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            运营通知 · Telegram
            {c.telegramEnabled && c.telegramBotTokenEnc && c.telegramChatId ? (
              <Badge tone="green" live>已启用</Badge>
            ) : (
              <Badge>未启用</Badge>
            )}
          </CardTitle>
          <CardDescription>
            当出现订单待核实、延迟到账、已付款但卡密不足、库存低于阈值或售罄时推送通知。请在 Telegram 联系 @BotFather 创建机器人获取 Token，
            将机器人拉入群组或直接私聊，再通过 @userinfobot 等工具获取 Chat ID。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <AdminForm action={saveTelegramAction} editVersion={configVersion(c, "telegram")} csrf={csrf} variant="outline" submitLabel="保存通知设置" className="grid max-w-xl gap-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="tgEnabled" defaultChecked={c.telegramEnabled} />
              启用 Telegram 通知
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="tg-token">Bot Token</Label>
              <Input
                id="tg-token"
                name="tgToken"
                type="password"
                autoComplete="off"
                placeholder={c.telegramBotTokenEnc ? "已保存，留空保持不变（输入 __CLEAR__ 清除）" : "未设置（格式如 123456:ABC-DEF…）"}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tg-chat">Chat ID</Label>
              <Input id="tg-chat" name="tgChatId" defaultValue={c.telegramChatId} placeholder="-1001234567890" className="font-mono" />
            </div>
          </AdminForm>
          <AdminForm action={sendTestNotificationAction} csrf={csrf} submitLabel="发送测试消息" variant="outline">
            <p className="text-xs text-muted">请先保存上方设置，再发送测试消息验证接收是否正常。</p>
          </AdminForm>
        </CardContent>
      </Card>

      <OperatorSettings csrf={csrf} />
      <Card className="desk-panel desk-setting" id="credentials">
        <CardHeader>
          <CardTitle>管理员凭据</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminForm action={changeCredentialsAction} csrf={csrf} submitLabel="更新凭据" variant="danger" confirmText="更新后所有已登录会话（包括当前会话）都将失效并需要重新登录，确认继续？" className="grid max-w-md gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="cur-pass">当前密码</Label>
              <Input id="cur-pass" name="currentPassword" type="password" required autoComplete="current-password" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-user">新用户名（可选）</Label>
              <Input id="new-user" name="newUsername" autoComplete="username" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-pass">新密码（可选，≥8 位）</Label>
              <Input id="new-pass" name="newPassword" type="password" autoComplete="new-password" />
            </div>
            <p className="text-xs text-muted">更新后所有会话将失效，需要重新登录。</p>
          </AdminForm>
        </CardContent>
      </Card>
    </div>
  );
}

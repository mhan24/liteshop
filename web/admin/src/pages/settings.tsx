import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, CopyBox, Field, Input, Notice, PageHeader, Switch, Textarea, errorMessage, unwrap } from "@liteshop/shared";
import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { QueryState, useAct } from "../components/common";
import { api, useIsOwner, type SecretInput, type Settings } from "../lib/api";

interface SecretState {
  text: string;
  clear: boolean;
}

const emptySecret: SecretState = { text: "", clear: false };

/** 留空表示保持不变；填写表示替换；勾选清除表示删除已保存的值。 */
function toSecret(state: SecretState): SecretInput | undefined {
  if (state.text) return { value: state.text };
  if (state.clear) return { clear: true };
  return undefined;
}

function SecretField({ label, saved, state, onChange, hint }: { label: string; saved: boolean; state: SecretState; onChange: (state: SecretState) => void; hint?: string }) {
  return (
    <div className="space-y-1.5">
      <Field label={<>{label} {saved ? <Badge variant="success" className="ml-1.5">已保存</Badge> : <Badge variant="secondary" className="ml-1.5">未设置</Badge>}</>}
        hint={hint ?? (saved ? "已加密保存，不会回显。留空表示保持不变。" : undefined)}>
        <Input type="password" autoComplete="off" maxLength={500} value={state.text} disabled={state.clear}
          placeholder={saved ? "留空保持不变" : ""} onChange={(e) => onChange({ text: e.target.value, clear: false })} />
      </Field>
      {saved && (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" className="h-3.5 w-3.5 accent-[#df1b41]" checked={state.clear} onChange={(e) => onChange({ text: "", clear: e.target.checked })} />
          清除已保存的值
        </label>
      )}
    </div>
  );
}

function Toggle({ checked, onChange, children }: { checked: boolean; onChange: (on: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
      <Switch checked={checked} onCheckedChange={onChange} />
      {children}
    </label>
  );
}

function Section({ title, desc, badge, error, pending, onSave, extra, children }: {
  title: string; desc: string; badge?: ReactNode; error: unknown; pending: boolean; onSave: () => void; extra?: ReactNode; children: ReactNode;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pending) onSave();
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">{title}{badge}</CardTitle>
        <CardDescription>{desc}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4">
          {children}
          {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
          <div className="flex flex-wrap items-center gap-2.5">
            <Button type="submit" loading={pending}>保存</Button>
            {extra}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

const enabledBadge = (on: boolean) => (on ? <Badge variant="success" dot>已启用</Badge> : <Badge variant="secondary">未启用</Badge>);

export function SettingsPage() {
  const isOwner = useIsOwner();
  const settings = useQuery({
    queryKey: ["settings"] as const,
    queryFn: () => unwrap(api.GET("/api/admin/settings")),
    enabled: isOwner,
    // 表单编辑期间不要被后台刷新打断；保存后会主动刷新。
    refetchOnWindowFocus: false,
  });
  if (!isOwner) return <Notice>系统设置仅店主可以查看与修改。</Notice>;
  return (
    <div className="space-y-6">
      <PageHeader title="系统设置" desc="店铺信息、收款、邮件、人机验证与告警。密钥类字段加密保存，保存后不再回显。" />
      <QueryState query={settings}>
        {(s) => (
          // key 带上版本号：保存成功后用服务端的最新值重建表单。
          <div className="grid items-start gap-6 xl:grid-cols-2">
            <SiteSection key={`site-${s.siteVersion}`} s={s} />
            <LitePaySection key={`litepay-${s.litepayVersion}`} s={s} />
            <SMTPSection key={`smtp-${s.smtpVersion}`} s={s} />
            <TurnstileSection key={`turnstile-${s.turnstileVersion}`} s={s} />
            <TelegramSection key={`telegram-${s.telegramVersion}`} s={s} />
          </div>
        )}
      </QueryState>
    </div>
  );
}

function SiteSection({ s }: { s: Settings }) {
  const [form, setForm] = useState({ ...s.site, announcement: s.site.announcement ?? "", supportUrl: s.site.supportUrl ?? "", lowStockThreshold: String(s.site.lowStockThreshold) });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/settings/site", {
      body: { siteName: form.siteName.trim(), announcement: form.announcement.trim(), supportUrl: form.supportUrl.trim(), lowStockThreshold: Number(form.lowStockThreshold) || 0, version: s.siteVersion },
    })),
    { success: "店铺信息已保存", silentError: true },
  );
  return (
    <Section title="店铺信息" desc={`商城地址 ${s.siteUrl}（由环境变量 SITE_URL 决定）。`} error={save.error} pending={save.isPending} onSave={() => save.mutate()}>
      <Field label="店铺名称" required><Input required maxLength={60} value={form.siteName} onChange={(e) => set({ siteName: e.target.value })} /></Field>
      <Field label="公告" hint="显示在商城每个页面顶部；留空不显示。"><Textarea rows={3} maxLength={500} value={form.announcement} onChange={(e) => set({ announcement: e.target.value })} /></Field>
      <Field label="客服链接" hint="显示在商城页脚，例如 Telegram 或邮箱链接。"><Input maxLength={300} placeholder="https://t.me/…" value={form.supportUrl} onChange={(e) => set({ supportUrl: e.target.value })} /></Field>
      <Field label="低库存告警阈值" hint="规格库存降到该值及以下时提醒；0 表示不提醒。">
        <Input type="number" min={0} max={100000} value={form.lowStockThreshold} onChange={(e) => set({ lowStockThreshold: e.target.value })} className="w-40" />
      </Field>
    </Section>
  );
}

function LitePaySection({ s }: { s: Settings }) {
  const [form, setForm] = useState({ ...s.litepay, currencies: s.litepay.currencies ?? "", timeoutMinutes: String(Math.round(s.litepay.timeoutSeconds / 60)) });
  const [token, setToken] = useState(emptySecret);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/settings/litepay", {
      body: {
        enabled: form.enabled, apiBase: form.apiBase.trim(), currencies: form.currencies.trim(), reselect: form.reselect,
        timeoutSeconds: (Number(form.timeoutMinutes) || 0) * 60, token: toSecret(token), version: s.litepayVersion,
      },
    })),
    { success: "收款设置已保存", silentError: true },
  );
  return (
    <Section title="LitePay 收款" badge={enabledBadge(s.litepay.enabled)} error={save.error} pending={save.isPending} onSave={() => save.mutate()}
      desc="买家通过 LitePay 收银台付款，到账后网关回调本店。">
      {s.paymentDriver === "mock" && <Notice>当前以模拟收款模式运行（PAYMENT_DRIVER=mock），买家不会真实付款。这里的配置在切换到 litepay 后生效。</Notice>}
      <Toggle checked={form.enabled} onChange={(on) => set({ enabled: on })}>启用收款</Toggle>
      <Field label="网关地址" required={form.enabled} hint="LitePay 的根地址，不带路径。修改地址时必须重新填写接口令牌。">
        <Input type="url" maxLength={300} placeholder="https://pay.example.com" value={form.apiBase} onChange={(e) => set({ apiBase: e.target.value })} />
      </Field>
      <SecretField label="接口令牌" saved={s.litepayHasToken} state={token} onChange={setToken} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="支付有效期（分钟）" required><Input type="number" min={1} max={1440} required value={form.timeoutMinutes} onChange={(e) => set({ timeoutMinutes: e.target.value })} /></Field>
        <Field label="可选币种" hint="逗号分隔；留空使用网关默认。"><Input maxLength={200} placeholder="USDT-TRC20,USDT-BEP20" value={form.currencies} onChange={(e) => set({ currencies: e.target.value })} /></Field>
      </div>
      <Toggle checked={form.reselect} onChange={(on) => set({ reselect: on })}>允许买家在收银台重选币种</Toggle>
      <CopyBox label="回调地址" value={s.notifyUrl} desc="网关需要能访问到这个地址；如网关有白名单，请放行它。" />
    </Section>
  );
}

function SMTPSection({ s }: { s: Settings }) {
  const [form, setForm] = useState({ ...s.smtp, username: s.smtp.username ?? "", port: String(s.smtp.port || 587) });
  const [password, setPassword] = useState(emptySecret);
  const [testTo, setTestTo] = useState("");
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/settings/smtp", {
      body: { enabled: form.enabled, host: form.host.trim(), port: Number(form.port) || 0, implicitTls: form.implicitTls, username: form.username.trim(), from: form.from.trim(), password: toSecret(password), version: s.smtpVersion },
    })),
    { success: "邮件设置已保存", silentError: true },
  );
  const test = useAct(() => unwrap(api.POST("/api/admin/settings/smtp/test", { body: { to: testTo.trim() } })), { success: "测试邮件已发出，请查收" });
  return (
    <Section title="邮件（SMTP）" badge={enabledBadge(s.smtp.enabled)} error={save.error} pending={save.isPending} onSave={() => save.mutate()}
      desc="用于发送卡密、注册与找回密码的验证码。未启用时买家只能在订单页查看卡密，且无法注册。"
      extra={
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
          <Input type="email" aria-label="测试收件邮箱" placeholder="测试收件邮箱" value={testTo} onChange={(e) => setTestTo(e.target.value)} className="w-52" />
          <Button type="button" variant="outline" disabled={!testTo.trim()} loading={test.isPending} onClick={() => test.mutate()}>发送测试邮件</Button>
        </div>
      }>
      <Toggle checked={form.enabled} onChange={(on) => set({ enabled: on })}>启用邮件</Toggle>
      <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
        <Field label="服务器" required={form.enabled}><Input maxLength={200} placeholder="smtp.example.com" value={form.host} onChange={(e) => set({ host: e.target.value })} /></Field>
        <Field label="端口" required={form.enabled}><Input type="number" min={1} max={65535} value={form.port} onChange={(e) => set({ port: e.target.value })} /></Field>
      </div>
      <Toggle checked={form.implicitTls} onChange={(on) => set({ implicitTls: on })}>连接即 TLS（通常是 465 端口；关闭则使用 STARTTLS）</Toggle>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="用户名"><Input autoComplete="off" maxLength={200} value={form.username} onChange={(e) => set({ username: e.target.value })} /></Field>
        <SecretField label="密码" saved={s.smtpHasPassword} state={password} onChange={setPassword} />
      </div>
      <Field label="发件人" required={form.enabled} hint="可带显示名，例如 LiteShop <noreply@example.com>。">
        <Input maxLength={200} value={form.from} onChange={(e) => set({ from: e.target.value })} />
      </Field>
      <p className="text-[11px] text-muted-foreground">测试邮件使用已保存的配置，请先保存再测试。</p>
    </Section>
  );
}

function TurnstileSection({ s }: { s: Settings }) {
  const [form, setForm] = useState({ ...s.turnstile });
  const [secret, setSecret] = useState(emptySecret);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/settings/turnstile", { body: { enabled: form.enabled, siteKey: form.siteKey.trim(), failOpen: form.failOpen, secret: toSecret(secret), version: s.turnstileVersion } })),
    { success: "人机验证设置已保存", silentError: true },
  );
  return (
    <Section title="人机验证（Turnstile）" badge={enabledBadge(s.turnstile.enabled)} error={save.error} pending={save.isPending} onSave={() => save.mutate()}
      desc="启用后，下单与发送验证码需要通过 Cloudflare Turnstile 验证，抵御脚本刷单。">
      <Toggle checked={form.enabled} onChange={(on) => set({ enabled: on })}>启用人机验证</Toggle>
      <Field label="站点密钥（Site Key）" required={form.enabled}><Input maxLength={200} value={form.siteKey} onChange={(e) => set({ siteKey: e.target.value })} className="font-mono-num" /></Field>
      <SecretField label="私钥（Secret Key）" saved={s.turnstileHasSecret} state={secret} onChange={setSecret} />
      <Toggle checked={form.failOpen} onChange={(on) => set({ failOpen: on })}>Turnstile 服务不可达时放行（关闭则拒绝下单）</Toggle>
    </Section>
  );
}

function TelegramSection({ s }: { s: Settings }) {
  const [form, setForm] = useState({ ...s.telegram });
  const [botToken, setBotToken] = useState(emptySecret);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/settings/telegram", { body: { enabled: form.enabled, chatId: form.chatId.trim(), botToken: toSecret(botToken), version: s.telegramVersion } })),
    { success: "告警设置已保存", silentError: true },
  );
  const test = useAct(() => unwrap(api.POST("/api/admin/settings/telegram/test")), { success: "测试消息已排队，请查看 Telegram" });
  return (
    <Section title="Telegram 告警" badge={enabledBadge(s.telegram.enabled)} error={save.error} pending={save.isPending} onSave={() => save.mutate()}
      desc="待核实订单、迟到款、付款后缺货、低库存与新售后会推送到指定会话。"
      extra={<Button type="button" variant="outline" loading={test.isPending} onClick={() => test.mutate()}>发送测试消息</Button>}>
      <Toggle checked={form.enabled} onChange={(on) => set({ enabled: on })}>启用告警</Toggle>
      <SecretField label="Bot Token" saved={s.telegramHasToken} state={botToken} onChange={setBotToken} />
      <Field label="Chat ID" required={form.enabled} hint="接收告警的用户、群组或频道 ID。"><Input maxLength={64} value={form.chatId} onChange={(e) => set({ chatId: e.target.value })} className="font-mono-num" /></Field>
      <p className="text-[11px] text-muted-foreground">测试消息使用已保存的配置，请先保存再测试。</p>
    </Section>
  );
}

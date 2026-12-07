import {
  Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, ConfirmDialog, CopyBox, Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, Field, Input, Notice, OrderTime, PageHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, errorMessage, unwrap,
} from "@liteshop/shared";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { FormDialog, QueryState, useAct } from "../components/common";
import { api, setSession, useIsOwner, useSession } from "../lib/api";
import type { Schemas } from "@liteshop/shared";

type Account = Schemas["AdminAccountDTO"];

export function AccountPage() {
  const isOwner = useIsOwner();
  return (
    <div className="space-y-6">
      <PageHeader title="账号" desc={isOwner ? "修改自己的登录信息，管理操作员账号。" : "修改自己的登录信息。"} />
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <Credentials />
        {isOwner && <Operators />}
      </div>
    </div>
  );
}

function Credentials() {
  const { data: session } = useSession();
  const [username, setUsername] = useState(session?.username ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const mismatch = confirm !== "" && confirm !== password;
  const save = useAct(
    () => unwrap(api.PUT("/api/admin/credentials", { body: { username: username.trim(), currentPassword, password } })),
    {
      success: "登录信息已更新，其他设备上的登录已失效",
      silentError: true,
      onDone: (next) => {
        // 改密会轮换会话，接口返回了新的 CSRF 令牌。
        setSession(next);
        setCurrentPassword("");
        setPassword("");
        setConfirm("");
      },
    },
  );
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!save.isPending && !mismatch && confirm === password) save.mutate();
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>登录信息</CardTitle>
        <CardDescription>保存后，本账号在其他设备上的登录会立即失效。</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} className="space-y-4">
          <Field label="用户名" required><Input required autoComplete="username" maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
          <Field label="当前密码" required>
            <Input type="password" required autoComplete="current-password" maxLength={128} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
          </Field>
          <Field label="新密码" required hint="12–128 位。">
            <Input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Field label="确认新密码" required error={mismatch ? "两次输入的密码不一致" : undefined}>
            <Input type="password" required maxLength={128} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </Field>
          {save.error ? <Notice tone="danger">{errorMessage(save.error)}</Notice> : null}
          <Button type="submit" loading={save.isPending}>保存</Button>
        </form>
      </CardContent>
    </Card>
  );
}

function Operators() {
  const operators = useQuery({
    queryKey: ["operators"] as const,
    queryFn: async () => (await unwrap(api.GET("/api/admin/operators"))).items ?? [],
  });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Schemas["CreateOperatorResponse"] | null>(null);
  const [revoking, setRevoking] = useState<Account | null>(null);
  const revoke = useAct(
    (a: Account) => unwrap(api.DELETE("/api/admin/operators/{id}", { params: { path: { id: a.id } } })),
    { success: "操作员已撤销，其登录立即失效", onDone: () => setRevoking(null) },
  );
  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-3">
        <div>
          <CardTitle>运营账号</CardTitle>
          <CardDescription className="mt-1">操作员可以处理订单、售后、商品与卡密；系统设置、退款登记与账号管理仅店主可用。</CardDescription>
        </div>
        <Button size="sm" className="shrink-0" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />新建操作员</Button>
      </CardHeader>
      <CardContent className="p-0">
        <QueryState query={operators}>
          {(items) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader><TableRow><TableHead>用户名</TableHead><TableHead>角色</TableHead><TableHead>创建时间</TableHead><TableHead /></TableRow></TableHeader>
                <TableBody>
                  {items.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="text-sm font-medium">{a.username}</TableCell>
                      <TableCell><Badge variant={a.role === "owner" ? "default" : "secondary"}>{a.role === "owner" ? "店主" : "操作员"}</Badge></TableCell>
                      <TableCell className="text-xs whitespace-nowrap text-muted-foreground"><OrderTime value={a.createdAt} /></TableCell>
                      <TableCell className="text-right">{a.role === "operator" && <Button variant="ghost" size="xs" onClick={() => setRevoking(a)}>撤销</Button>}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryState>
      </CardContent>

      {creating && <CreateOperatorDialog onClose={() => setCreating(false)} onCreated={setCreated} />}
      <Dialog open={created !== null} onOpenChange={(open) => { if (!open) setCreated(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>操作员已创建</DialogTitle>
            <DialogDescription>初始密码只显示这一次，请立即转交给对方，并提醒其登录后修改密码。</DialogDescription>
          </DialogHeader>
          {created && (
            <div className="space-y-3">
              <CopyBox label="用户名" value={created.account.username} />
              <CopyBox label="初始密码" value={created.password} />
            </div>
          )}
          <DialogFooter><Button onClick={() => setCreated(null)}>我已保存</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={revoking !== null} onOpenChange={() => setRevoking(null)} title={`撤销操作员「${revoking?.username ?? ""}」？`} danger loading={revoke.isPending} confirmLabel="撤销"
        description="该账号会被删除，已登录的会话立即失效。其历史操作记录会保留。" onConfirm={() => revoking && revoke.mutate(revoking)} />
    </Card>
  );
}

function CreateOperatorDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (result: Schemas["CreateOperatorResponse"]) => void }) {
  const [username, setUsername] = useState("");
  const act = useAct(
    () => unwrap(api.POST("/api/admin/operators", { body: { username: username.trim() } })),
    { silentError: true, onDone: (result) => { onClose(); onCreated(result); } },
  );
  return (
    <FormDialog open onClose={onClose} title="新建操作员" description="系统会生成一个随机初始密码。" pending={act.isPending} error={act.error} submitLabel="创建" onSubmit={() => act.mutate()}>
      <Field label="用户名" required><Input required autoFocus autoComplete="off" maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
    </FormDialog>
  );
}

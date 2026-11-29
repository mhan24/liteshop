import { eq } from "drizzle-orm";
import { db } from "@/db";
import { admins } from "@/db/schema";
import { createOperator, revokeOperator } from "@/actions/operators";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { AdminForm } from "./admin-form";

export async function OperatorSettings({ csrf }: { csrf: string }) {
  const staff = await db.select({ id: admins.id, username: admins.username }).from(admins)
    .where(eq(admins.role, "operator")).orderBy(admins.username);
  return (
    <Card className="desk-panel desk-setting" id="operators">
      <CardHeader><CardTitle>运营账号</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <p className="text-sm text-muted">运营可管理商品和库存、处理订单与售后。登记退款和更改系统设置需要店主权限。</p>
        <AdminForm csrf={csrf} action={createOperator} variant="outline" submitLabel="创建运营账号" className="grid max-w-md gap-3">
          <div><Label htmlFor="staff-name">用户名</Label><Input id="staff-name" name="username" maxLength={64} required autoComplete="off" /></div>
          <div><Label htmlFor="staff-pass">初始密码（至少 12 字符）</Label><Input id="staff-pass" name="password" type="password" minLength={12} maxLength={128} required autoComplete="new-password" /></div>
        </AdminForm>
        {staff.map((person) => (
          <AdminForm key={person.id} csrf={csrf} action={revokeOperator} inline variant="danger" submitLabel="撤销权限" confirmText={`撤销 ${person.username} 的后台访问权限？当前会话将立即失效。`}>
            <span>{person.username}</span><input type="hidden" name="id" value={person.id} />
          </AdminForm>
        ))}
      </CardContent>
    </Card>
  );
}

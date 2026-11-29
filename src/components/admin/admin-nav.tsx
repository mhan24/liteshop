"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function AdminNav({
  base,
  groups,
}: {
  base: string;
  groups: { name: string; items: [string, string][] }[];
}) {
  const pathname = usePathname();
  return (
    <nav className="desk-nav" aria-label="管理后台">
      {groups.map((group) => (
        <div key={group.name} className="desk-nav-group">
          <p>{group.name}</p>
          {group.items.map(([href, label]) => {
            const active = pathname === href || (href !== base && pathname.startsWith(href + "/"));
            return (
              <Link key={href} href={href} aria-current={active ? "page" : undefined}>
                {label}
                <span aria-hidden="true">↗</span>
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

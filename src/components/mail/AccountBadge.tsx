import type { Account } from "@/types";
import { accountVar } from "@/lib/colors";

export function accountInitial(email: string) {
  return (email.split("@")[1] || email).charAt(0).toUpperCase();
}

export function AccountBadge({ account }: { account: Account }) {
  const color = accountVar(account.colorIndex);
  return (
    <span
      aria-hidden="true"
      data-mach="account-avatar"
      className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] text-[10px] font-semibold leading-none"
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 20%, var(--surface))`,
        color: `color-mix(in srgb, ${color} 58%, var(--foreground))`,
      }}
    >
      {account.initials || accountInitial(account.email)}
    </span>
  );
}

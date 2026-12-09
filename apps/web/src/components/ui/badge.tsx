import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { statusChip } from "@/lib/status";

const badgeVariants = cva("inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium", {
  variants: {
    variant: {
      default: "border-transparent bg-primary text-primary-foreground",
      secondary: "border-transparent bg-secondary text-secondary-foreground",
      outline: "text-foreground",
      destructive: "border-transparent bg-destructive text-white",
      warning: "border-amber-300 bg-amber-50 text-amber-900",
      info: "border-blue-300 bg-blue-50 text-blue-900",
      success: "border-emerald-300 bg-emerald-50 text-emerald-900",
    },
  },
  defaultVariants: { variant: "default" },
});

type BadgeProps = React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants> & {
  /** Aufgabenstatus: Farben aus `lib/status.ts` (Board und Aufgabenseite benutzen dieselbe Zuordnung); der Status steht weiter als Text im Inhalt. */
  status?: string;
};

export function Badge({ className, variant, status, style, ...props }: BadgeProps) {
  const chip = status === undefined ? undefined : statusChip(status);
  return <span className={cn(badgeVariants({ variant: chip ? "secondary" : variant }), className)} style={chip ? { ...chip, ...style } : style} {...props} />;
}

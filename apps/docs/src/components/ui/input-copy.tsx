"use client";

import { forwardRef, Fragment, useEffect, useRef, useState, type HTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import { useIcons } from "@/lib/icon-context";

interface InputCopyProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  value: string;
  label?: string;
  onCopy?: () => void;
  disabled?: boolean;
  variant?: "icon" | "button";
  align?: "right" | "left";
}

const InputCopy = forwardRef<HTMLDivElement, InputCopyProps>(
  (
    { value, label, onCopy, disabled, variant = "icon", align = "right", className, ...props },
    ref,
  ) => {
    const icons = useIcons();
    const CopyIcon = icons.copy;
    const CheckIcon = icons.check;
    const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
    const timeoutRef = useRef<ReturnType<typeof setTimeout>>(null);

    useEffect(
      () => () => {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
      },
      [],
    );

    async function copy() {
      if (disabled) return;
      try {
        await navigator.clipboard.writeText(value);
        setStatus("copied");
        onCopy?.();
      } catch {
        setStatus("error");
      }
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => setStatus("idle"), 2000);
    }

    const Icon = status === "copied" ? CheckIcon : CopyIcon;
    const action = (
      <button
        type="button"
        disabled={disabled}
        aria-label={`Copy ${value}`}
        className={cn(
          "group flex min-h-11 w-full items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 text-left font-mono text-sm text-[var(--text-soft)] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--signal)] motion-reduce:transition-none",
          status === "copied" && "border-[var(--cache)] text-[var(--text)]",
          status === "error" && "border-[var(--danger)]",
          !disabled && "hover:border-[var(--line-strong)] hover:text-[var(--text)]",
          disabled && "cursor-not-allowed opacity-50",
        )}
        onClick={copy}
      >
        {align === "left" ? <Icon className="size-4 shrink-0" aria-hidden="true" /> : null}
        <span className="min-w-0 flex-1 text-xs sm:text-sm">
          {/* Wrap between words only, so a flag like --dry-run never splits at a
              hyphen; a URL too long for any line may still break. */}
          {value.split(" ").map((word, index) => (
            <Fragment key={`${word}-${index}`}>
              {index > 0 ? " " : null}
              <span className={word.length > 24 ? "[overflow-wrap:anywhere]" : "whitespace-nowrap"}>
                {word}
              </span>
            </Fragment>
          ))}
        </span>
        {align === "right" ? <Icon className="size-4 shrink-0" aria-hidden="true" /> : null}
        {variant === "button" ? (
          <span className="shrink-0 font-sans text-xs font-semibold">
            {status === "copied" ? "Copied" : status === "error" ? "Copy failed" : "Copy"}
          </span>
        ) : null}
      </button>
    );

    return (
      <div ref={ref} className={cn("grid gap-1.5", className)} {...props}>
        {label ? <span className="sr-only">{label}</span> : null}
        {action}
        <span className="sr-only" aria-live="polite">
          {status === "copied" ? "Copied" : status === "error" ? "Copy failed" : ""}
        </span>
      </div>
    );
  },
);
InputCopy.displayName = "InputCopy";

export { InputCopy };
export type { InputCopyProps };
export default InputCopy;

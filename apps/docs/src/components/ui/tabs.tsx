"use client";

import {
  createContext,
  forwardRef,
  useContext,
  useId,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

interface TabsContextValue {
  value: string;
  setValue: (value: string) => void;
  baseId: string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabs() {
  const context = useContext(TabsContext);
  if (!context) throw new Error("Tabs components must be used within Tabs");
  return context;
}

interface TabsProps extends HTMLAttributes<HTMLDivElement> {
  defaultValue: string;
  value?: string;
  onValueChange?: (value: string) => void;
  children: ReactNode;
}

const Tabs = forwardRef<HTMLDivElement, TabsProps>(
  ({ defaultValue, value, onValueChange, className, children, ...props }, ref) => {
    const [uncontrolled, setUncontrolled] = useState(defaultValue);
    const selected = value ?? uncontrolled;
    const baseId = useId();
    const setValue = (next: string) => {
      if (value === undefined) setUncontrolled(next);
      onValueChange?.(next);
    };
    return (
      <TabsContext.Provider value={{ value: selected, setValue, baseId }}>
        <div ref={ref} className={cn("w-full", className)} {...props}>
          {children}
        </div>
      </TabsContext.Provider>
    );
  },
);
Tabs.displayName = "Tabs";

const TabsList = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className, children, ...props }, ref) => {
    function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const list = event.currentTarget;
      const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      event.preventDefault();
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? tabs.length - 1
            : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next]?.focus();
      tabs[next]?.click();
    }
    return (
      <div
        ref={ref}
        role="tablist"
        className={cn(
          "flex w-fit max-w-full gap-1 overflow-x-auto rounded-xl bg-[var(--surface-2)] p-1 shadow-[inset_0_0_0_1px_var(--line)]",
          className,
        )}
        onKeyDown={onKeyDown}
        {...props}
      >
        {children}
      </div>
    );
  },
);
TabsList.displayName = "TabsList";

interface TabItemProps extends Omit<HTMLAttributes<HTMLButtonElement>, "children"> {
  value: string;
  label: ReactNode;
}

const TabItem = forwardRef<HTMLButtonElement, TabItemProps>(
  ({ value, label, className, onClick, ...props }, ref) => {
    const tabs = useTabs();
    const selected = tabs.value === value;
    return (
      <button
        ref={ref}
        type="button"
        role="tab"
        id={`${tabs.baseId}-${value}-tab`}
        aria-controls={`${tabs.baseId}-${value}-panel`}
        aria-selected={selected}
        tabIndex={selected ? 0 : -1}
        className={cn(
          "shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--text-soft)] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--signal)] motion-reduce:transition-none",
          selected
            ? "bg-[var(--bg-raise)] text-[var(--text)] shadow-[inset_0_0_0_1px_var(--line-strong),0_1px_2px_rgb(0_0_0/0.18)]"
            : "hover:text-[var(--text)]",
          className,
        )}
        onClick={(event) => {
          tabs.setValue(value);
          onClick?.(event);
        }}
        {...props}
      >
        {label}
      </button>
    );
  },
);
TabItem.displayName = "TabItem";

interface TabPanelProps extends HTMLAttributes<HTMLDivElement> {
  value: string;
}

const TabPanel = forwardRef<HTMLDivElement, TabPanelProps>(
  ({ value, className, children, ...props }, ref) => {
    const tabs = useTabs();
    const selected = tabs.value === value;
    return (
      <div
        ref={ref}
        role="tabpanel"
        id={`${tabs.baseId}-${value}-panel`}
        aria-labelledby={`${tabs.baseId}-${value}-tab`}
        hidden={!selected}
        className={cn("mt-4 outline-none", className)}
        {...props}
      >
        {children}
      </div>
    );
  },
);
TabPanel.displayName = "TabPanel";

export { Tabs, TabsList, TabItem, TabPanel };
export type { TabsProps, TabItemProps, TabPanelProps };

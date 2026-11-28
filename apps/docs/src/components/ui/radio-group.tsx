"use client";

import {
  createContext,
  forwardRef,
  useContext,
  useId,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

interface RadioGroupContextValue {
  name: string;
  value?: string;
  setValue: (value: string) => void;
}

const RadioGroupContext = createContext<RadioGroupContextValue | null>(null);

function useRadioGroupContext() {
  const context = useContext(RadioGroupContext);
  if (!context) throw new Error("RadioItem must be used within a RadioGroup");
  return context;
}

interface RadioGroupProps extends Omit<HTMLAttributes<HTMLDivElement>, "onSelect"> {
  children: ReactNode;
  selectedIndex?: number;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}

const RadioGroup = forwardRef<HTMLDivElement, RadioGroupProps>(
  ({ children, value, defaultValue, onValueChange, className, ...props }, ref) => {
    const [uncontrolled, setUncontrolled] = useState(defaultValue);
    const selected = value ?? uncontrolled;
    const name = useId();
    const setValue = (next: string) => {
      if (value === undefined) setUncontrolled(next);
      onValueChange?.(next);
    };
    return (
      <RadioGroupContext.Provider value={{ name, value: selected, setValue }}>
        <div ref={ref} role="radiogroup" className={cn("grid gap-1", className)} {...props}>
          {children}
        </div>
      </RadioGroupContext.Provider>
    );
  },
);
RadioGroup.displayName = "RadioGroup";

interface RadioItemProps extends Omit<HTMLAttributes<HTMLLabelElement>, "children"> {
  index?: number;
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

const RadioItem = forwardRef<HTMLLabelElement, RadioItemProps>(
  ({ value, label, disabled, className, ...props }, ref) => {
    const group = useRadioGroupContext();
    const checked = group.value === value;
    return (
      <label
        ref={ref}
        className={cn(
          "flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-[var(--text-soft)] transition-colors duration-150 motion-reduce:transition-none",
          checked &&
            "bg-[var(--surface-2)] text-[var(--text)] shadow-[inset_0_0_0_1px_var(--line)]",
          !disabled && "hover:bg-[var(--surface-2)] hover:text-[var(--text)]",
          disabled && "cursor-not-allowed opacity-50",
          className,
        )}
        {...props}
      >
        <input
          type="radio"
          name={group.name}
          value={value}
          checked={checked}
          disabled={disabled}
          className="size-4 shrink-0 accent-[var(--signal)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--signal)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]"
          onChange={() => group.setValue(value)}
        />
        <span>{label}</span>
      </label>
    );
  },
);
RadioItem.displayName = "RadioItem";

export { RadioGroup, RadioItem };
export default RadioGroup;

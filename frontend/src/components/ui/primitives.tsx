import { Skeleton } from "@/components/ui/skeleton";
import { cloneElement, isValidElement, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref } from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from "lucide-react";

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

/**
 * A section of a page: one step of paper over the ground, no border and no
 * shadow. What it holds is divided by hairlines and space, never by boxes
 * inside the box.
 */
export function Card({ className, children, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <section className={cx("min-w-0 bg-surface", className)} {...rest}>
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  action,
  className,
}: {
  title: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cx("flex items-start justify-between gap-4 border-b border-rule px-5 py-4", className)}>
      <div className="min-w-0">
        <h2 className="text-base leading-snug font-semibold text-ink sm:truncate">{title}</h2>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </header>
  );
}

// ---------------------------------------------------------------------------
// Button
// ---------------------------------------------------------------------------

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-action text-action-ink hover:bg-action-hover",
  secondary: "border border-control bg-surface text-ink hover:bg-surface-2",
  ghost: "text-ink-2 hover:bg-surface-2 hover:text-ink",
  // The solid pair, never white on `danger`: on graphite that is 2.27:1.
  danger: "bg-danger-solid text-danger-solid-ink hover:opacity-90",
};

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  loading?: boolean;
}) {
  const sizes = { sm: "h-8 px-3 text-xs", md: "h-10 px-4 text-sm", lg: "h-11 px-5 text-sm" };
  return (
    <button
      className={cx(
        "inline-flex items-center justify-center gap-2 font-medium transition",
        "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50",
        BUTTON_VARIANTS[variant],
        sizes[size],
        className,
      )}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

export type Tone = "verified" | "accent" | "info" | "warning" | "danger" | "neutral";

const TONES: Record<Tone, string> = {
  verified: "bg-verified-soft text-verified border-rule",
  accent: "bg-surface-2 text-ink border-control",
  info: "bg-info-soft text-info border-rule",
  warning: "bg-warning-soft text-warning border-rule",
  danger: "bg-danger-soft text-danger border-rule",
  neutral: "bg-surface-2 text-ink-2 border-rule",
};

export function Badge({
  tone = "neutral",
  icon,
  children,
  className,
}: {
  tone?: Tone;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap",
        TONES[tone],
        className,
      )}
    >
      {icon}
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Form fields
// ---------------------------------------------------------------------------

/** The aria-describedby of the input inside a `Field`: its error, else its hint. */
export function fieldDescribedBy(htmlFor: string, error?: string | null, hint?: ReactNode): string | undefined {
  if (error) return `${htmlFor}-error`;
  return hint ? `${htmlFor}-hint` : undefined;
}

/**
 * The field's control, naming its error or hint for a screen reader: added when
 * the caller did not say so itself. Only a lone element takes it.
 */
function describedControl(control: ReactNode, id: string, hasError: boolean, hasHint: boolean): ReactNode {
  const describedBy = hasError ? `${id}-error` : hasHint ? `${id}-hint` : null;
  if (!describedBy || !isValidElement<Record<string, unknown>>(control) || control.props["aria-describedby"]) return control;
  return cloneElement(control, { "aria-describedby": describedBy, ...(hasError ? { "aria-invalid": true } : null) });
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-xs font-medium text-ink-2">
        {label}
      </label>
      {describedControl(children, htmlFor, Boolean(error), Boolean(hint))}
      {error ? (
        <p id={`${htmlFor}-error`} className="text-xs text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Input({
  className,
  invalid,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean; ref?: Ref<HTMLInputElement> }) {
  return (
    <input
      className={cx(
        "h-10 w-full border bg-surface px-3 text-sm text-ink placeholder:text-muted transition",
        "focus:border-action focus:ring-1 focus:ring-action focus:outline-none",
        invalid ? "border-danger" : "border-control",
        className,
      )}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

// ---------------------------------------------------------------------------
// Alerts, skeletons, misc
// ---------------------------------------------------------------------------

const ALERT_ICONS = {
  error: XCircle,
  success: CheckCircle2,
  info: Info,
  warning: AlertTriangle,
};

const ALERT_TONES = {
  error: "border-danger bg-danger-soft text-danger",
  success: "border-verified bg-verified-soft text-verified",
  info: "border-info bg-info-soft text-info",
  warning: "border-warning bg-warning-soft text-warning",
};

export function Alert({
  tone,
  title,
  children,
  className,
  band = false,
}: {
  tone: keyof typeof ALERT_ICONS;
  title?: string;
  children?: ReactNode;
  className?: string;
  /** A compliance notice: a solid band across its column, words only. */
  band?: boolean;
}) {
  const Icon = ALERT_ICONS[tone];
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cx("flex gap-2.5 px-3 py-2.5 text-sm", band ? "border-y" : "border", ALERT_TONES[tone], className)}
    >
      {band ? null : <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />}
      <div className="min-w-0 space-y-0.5">
        {title ? <p className="font-semibold">{title}</p> : null}
        {/* No opacity: the warning tone on its soft background needs full strength for 4.5:1. */}
        {children ? <div className="text-[13px] leading-relaxed">{children}</div> : null}
      </div>
    </div>
  );
}

/* A client component of its own: loading screens render on the server, and it takes a ref. */
export { Skeleton };

/** The part of a page that is loading: `aria-busy`, with what is awaited said once. */
export function LoadingRegion({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div role="status" aria-busy="true" className={className}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium tracking-wide text-muted uppercase">{label}</dt>
      <dd className="mt-1 truncate text-sm font-semibold text-ink tabular-nums">{value}</dd>
      {hint ? <dd className="mt-0.5 text-xs text-muted">{hint}</dd> : null}
    </div>
  );
}

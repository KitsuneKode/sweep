import { Link } from "@tanstack/react-router";
import {
  Archive,
  ArrowRight,
  Ban,
  Check,
  Copy,
  Hammer,
  Keyboard,
  Package,
  ReceiptText,
  RotateCcw,
  ScanSearch,
  ShieldCheck,
  SlidersHorizontal,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { InputCopy } from "@/components/ui/input-copy";
import { TabItem, TabPanel, Tabs, TabsList } from "@/components/ui/tabs";
import {
  AGENT_PROMPT,
  AUTOMATION,
  BENCH,
  BENCH_FACTS,
  CATALOG,
  CATALOG_NAMES,
  ERROR_CODES,
  IDLE_REPORT,
  INSTALL,
  KEY_GROUPS,
  LANDING_SCAN_FIXTURE,
  PHASES,
  type RebuildCost,
  RACE,
  STREAM_EVENTS,
  formatBinaryBytes,
} from "./content";
import { SiteFooter, SiteHeader } from "../site-chrome";

export function Landing() {
  const rootRef = useRef<HTMLDivElement>(null);
  useReveal(rootRef);
  return (
    <div className="sw" ref={rootRef}>
      <SiteHeader />
      <main id="main-content" tabIndex={-1} className="sw-frame">
        <Hero />
        <TuiScreenshotSlot />
        <CatalogStrip />
        <Idle />
        <Refuses />
        <Speed />
        <Keys />
        <Automation />
        <Start />
      </main>
      <SiteFooter />
    </div>
  );
}

/* ── Shared pieces ──────────────────────────────────────────────────── */

function SectionHead({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <header className="sw-head" data-reveal>
      <h2 id={id}>{title}</h2>
      <div className="sw-head-aside">{children}</div>
    </header>
  );
}

/** A framed fragment of the product with a folder-tab label and a caption. */
function Panel({
  tab,
  icon: Icon,
  title,
  children,
  caption,
  className,
}: {
  tab: string;
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  caption: ReactNode;
  className?: string;
}) {
  return (
    <figure className={`sw-panel ${className ?? ""}`} data-reveal>
      <div className="sw-panel-stage">
        <span className="sw-panel-tab">{tab}</span>
        {children}
      </div>
      <figcaption>
        <p className="sw-panel-title">
          <Icon aria-hidden="true" />
          {title}
        </p>
        <p>{caption}</p>
      </figcaption>
    </figure>
  );
}

function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      setCopied(false);
    }
  }, [text]);
  return [copied, copy] as const;
}

/* ── Hero: the product is the hero ──────────────────────────────────── */

function Hero() {
  const [copied, copy] = useCopy(AGENT_PROMPT);
  return (
    <section className="sw-hero" aria-labelledby="hero-title">
      <div className="sw-hero-grid">
        <div className="sw-hero-copy">
          <h1 id="hero-title">Find node_modules and target. Reclaim gigabytes safely.</h1>
          <p className="sw-hero-lead">
            sweep is a free, open-source CLI that finds build output across your projects, shows
            what each artifact is, and removes only what you tick.
          </p>
          <div className="sw-hero-actions">
            <Link to="/docs/$" params={{ _splat: "users/getting-started" }} className="sw-btn">
              Get started <ArrowRight aria-hidden="true" />
            </Link>
            <button type="button" className="sw-btn sw-btn-ghost" onClick={copy}>
              <span className="sw-icon-swap" key={copied ? "done" : "idle"} aria-hidden="true">
                {copied ? <Check /> : <Copy />}
              </span>
              <span className="sw-copy-label-full">
                {copied ? "Prompt copied" : "Copy prompt for your coding agent"}
              </span>
              <span className="sw-copy-label-short">
                {copied ? "Prompt copied" : "Copy agent prompt"}
              </span>
            </button>
          </div>
          <div className="sw-hero-cmds">
            <InputCopy
              data-ui
              className="sw-hero-cmd"
              value="bunx @kitsunekode/sweep ui ."
              label="Try the terminal UI (Bun)"
            />
            <InputCopy
              data-ui
              className="sw-hero-cmd"
              value="npx @kitsunekode/sweep --dry-run ."
              label="Or preview a cleanup on Node"
            />
          </div>
        </div>
        <div className="sw-hero-demo">
          <StorageCard />
        </div>
      </div>
      <ol className="sw-phases" aria-label="How a run goes">
        {PHASES.map((step) => (
          <li key={step.id}>
            <span className="sw-phases-name">{step.name}</span>
            <span className="sw-phases-line">{step.line}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const COST_ICONS = {
  cache: RotateCcw,
  install: Package,
  build: Hammer,
  custom: SlidersHorizontal,
} as const;

function StorageCard() {
  const { totalBytes, candidateCount, segments, artifacts } = LANDING_SCAN_FIXTURE;
  const groups = segments.filter((segment) => segment.bytes > 0);
  const [selected, setSelected] = useState<RebuildCost | null>(null);
  const [hovered, setHovered] = useState<RebuildCost | null>(null);
  const active = hovered ?? selected;
  const files = artifacts.filter((artifact) => artifact.cost === active);
  return (
    <figure className="sw-storage-card" data-ui>
      <figcaption>
        <span className="sw-storage-kicker">Sample scan · {candidateCount} artifacts</span>
        <span className="sw-storage-headline">
          <strong>{formatBinaryBytes(totalBytes)}</strong>
          <span>reclaimable output</span>
        </span>
        <span className="sw-storage-sub">
          Select a segment to see the folders. Nothing is queued.
        </span>
      </figcaption>
      <div
        className="sw-storage-bar"
        role="group"
        aria-label="Sample folders by rebuild cost"
        onPointerLeave={() => setHovered(null)}
        onPointerCancel={() => setHovered(null)}
        onKeyDown={(event) => {
          setHovered(null);
          if (event.key === "Escape") setSelected(null);
        }}
      >
        {groups.map(({ cost, label, bytes }) => (
          <button
            type="button"
            key={cost}
            data-cost={cost}
            data-muted={active && active !== cost ? "" : undefined}
            style={{ flexBasis: `${(bytes / totalBytes) * 100}%` }}
            aria-label={`${label}, ${formatBinaryBytes(bytes)}`}
            aria-pressed={selected === cost}
            aria-controls="sample-folders"
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setHovered(cost);
            }}
            onClick={() => {
              setHovered(null);
              setSelected(selected === cost ? null : cost);
            }}
          />
        ))}
      </div>
      <ul className="sw-storage-legend">
        {groups.map(({ cost, label, bytes }) => {
          const Icon = COST_ICONS[cost];
          return (
            <li key={cost} data-cost={cost} data-active={active === cost || undefined}>
              <Icon aria-hidden="true" />
              <span>{label}</span>
              <strong>{formatBinaryBytes(bytes)}</strong>
            </li>
          );
        })}
      </ul>
      <div className="sw-storage-insight" id="sample-folders" role="status" aria-atomic="true">
        {active ? (
          files.map(({ path, bytes }) => (
            <div key={path}>
              <code>{path}</code>
              <strong>{formatBinaryBytes(bytes)}</strong>
            </div>
          ))
        ) : (
          <p>
            {formatBinaryBytes(LANDING_SCAN_FIXTURE.installAndBuildBytes)} of the total is in{" "}
            <code>node_modules</code> and <code>target</code> folders.
          </p>
        )}
      </div>
    </figure>
  );
}

function TuiScreenshotSlot() {
  return (
    <section className="sw-shot-slot" aria-labelledby="shot-title">
      <div>
        <p className="sw-shot-kicker">Terminal UI</p>
        <h2 id="shot-title">Review every artifact before anything moves</h2>
        <p>
          The full view streams scan results, separates safe output from guarded rows, and keeps the
          queue empty until you choose what goes. The capture follows the site theme.
        </p>
      </div>
      <div className="sw-shot-frame">
        <img
          className="sw-shot-image sw-shot-image-dark"
          src="/tui-full-dark.webp"
          width="1200"
          height="749"
          alt="sweep terminal UI full view in dark mode, listing node_modules, target, cache artifacts, and dangerous custom output with nothing queued"
          loading="lazy"
          decoding="async"
        />
        <img
          className="sw-shot-image sw-shot-image-light"
          src="/tui-full-light.webp"
          width="1200"
          height="749"
          alt="sweep terminal UI full view in light mode, listing node_modules, target, cache artifacts, and dangerous custom output with nothing queued"
          loading="lazy"
          decoding="async"
        />
      </div>
    </section>
  );
}

/* ── Catalog strip (the logo-cloud slot, with what it actually knows) ─ */

function CatalogStrip() {
  const row = CATALOG_NAMES.map((entry) => (
    <li key={entry.name} data-default={entry.byDefault}>
      <code>{entry.name}</code>
    </li>
  ));
  return (
    <section className="sw-catalog" aria-labelledby="catalog-title">
      <div className="sw-catalog-head">
        <h2 id="catalog-title">Knows {CATALOG_NAMES.length} kinds of build output</h2>
        <p>
          <span className="sw-legend sw-legend-on">On by default</span>
          <span className="sw-legend">Opt-in</span>
        </p>
      </div>
      <div className="sw-marquee">
        <ul>{row}</ul>
        <ul aria-hidden="true">{row}</ul>
      </div>
    </section>
  );
}

/* ── Idle projects: what a disk analyser cannot know ────────────────── */

const IDLE_FACTS: { term: string; detail: ReactNode }[] = [
  {
    term: "When you last worked on it",
    detail:
      "From the project's git index and history and its own files, never its build output. A reinstall does not make a forgotten project look busy.",
  },
  {
    term: "Idle projects first",
    detail: (
      <>
        <code>sweep --idle 30d</code> selects only what nobody has touched for a month. The terminal
        UI offers the same queue in one action.
      </>
    ),
  },
  {
    term: "What it does to your disk",
    detail:
      "Free space now and after, and a warning when the selection includes a project you worked on today: the next build brings it straight back.",
  },
];

function Idle() {
  return (
    <section className="sw-section" aria-labelledby="idle-title">
      <SectionHead id="idle-title" title="Knows which projects you left">
        <p>
          A disk analyser sees sizes. sweep also sees when you last touched the project around each
          folder, so the easy wins come first and today's work stays put.{" "}
          <Link to="/docs/$" params={{ _splat: "users/commands" }}>
            Read about --idle
          </Link>
        </p>
      </SectionHead>
      <div className="sw-idle">
        <figure className="sw-report" data-ui data-reveal>
          <span className="sw-panel-tab">sweep --dry-run · illustrative</span>
          <p className="sw-report-head">
            <strong>{formatBinaryBytes(IDLE_REPORT.selectedBytes)}</strong> selected of{" "}
            {formatBinaryBytes(IDLE_REPORT.foundBytes)} found · {IDLE_REPORT.selectedCount} of{" "}
            {IDLE_REPORT.rows.length} selected
          </p>
          <p className="sw-report-dim">
            disk {formatBinaryBytes(IDLE_REPORT.diskFreeBytes)} free of{" "}
            {formatBinaryBytes(IDLE_REPORT.diskTotalBytes)} → up to{" "}
            {formatBinaryBytes(IDLE_REPORT.projectedFreeBytes)} free
          </p>
          <p className="sw-report-warn">
            ! {formatBinaryBytes(IDLE_REPORT.todayBytes)} is in a project worked on today (shop)
          </p>
          <p className="sw-report-tip">
            → {formatBinaryBytes(IDLE_REPORT.idleBytes)} is in projects idle 30+ days:{" "}
            <span>sweep --idle 30d</span>
          </p>
          <ul>
            {IDLE_REPORT.rows.map((row) => (
              <li key={row.path} data-picked={row.picked}>
                <span aria-hidden="true">{row.picked ? "●" : "○"}</span>
                <span>{row.path}</span>
                <span>{formatBinaryBytes(row.bytes)}</span>
                <span>idle {row.idle}</span>
              </li>
            ))}
          </ul>
        </figure>
        <dl className="sw-idle-facts">
          {IDLE_FACTS.map((fact) => (
            <div key={fact.term} data-reveal>
              <dt>{fact.term}</dt>
              <dd>{fact.detail}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

/* ── Built to refuse: the bento ─────────────────────────────────────── */

const REFUSAL_ROWS: [string, string, string][] = [
  ["Filesystem roots", "Scan target", "Refused"],
  ["Anything inside .git", "Any candidate", "Blocked"],
  ["Replaced since the scan", "Entry at apply", "Refused"],
  ["Replaced scan root", "Whole apply", "Refused"],
  ["Mount crossings (Linux)", "During removal", "Refused"],
  ["Incomplete scan", "Apply and export", "Blocked"],
  ["Over the size ceiling", "Apply", "Needs --force-large"],
];

function Refuses() {
  const [active, setActive] = useState(0);
  const item = CATALOG[active]!;
  return (
    <section className="sw-section" aria-labelledby="safety-title">
      <SectionHead id="safety-title" title="Safety refuses what it cannot prove">
        <p>
          A name match is a candidate, not a verdict. sweep explains every item, checks it again
          right before removal, and accounts for every outcome.{" "}
          <Link to="/docs/$" params={{ _splat: "users/safety" }}>
            Read the safety model
          </Link>
        </p>
      </SectionHead>

      <ul className="sw-safety-facts" aria-label="Safety facts">
        <li>
          Reclaimable means safe plus caution. Dangerous and blocked stay guarded and excluded.
        </li>
        <li>A tilde means the size is partial or approximate.</li>
        <li>Shared hardlinked inodes are counted once.</li>
        <li>Unknown activity or unverifiable tracked state is not preselected.</li>
      </ul>

      <div className="sw-bento">
        <Panel
          tab="inspect"
          icon={ScanSearch}
          title="Every item explains itself"
          caption="Pattern, reason, default and risk tier, visible before anything is selected."
        >
          <div className="sw-inspect" data-ui>
            <ul className="sw-inspect-picks" aria-label="Pick an artifact kind">
              {CATALOG.map((entry, index) => (
                <li key={entry.name}>
                  <button
                    type="button"
                    aria-pressed={index === active}
                    onClick={() => setActive(index)}
                  >
                    {entry.name}
                  </button>
                </li>
              ))}
            </ul>
            <dl key={item.name}>
              <div>
                <dt>Path</dt>
                <dd>{item.example}</dd>
              </div>
              <div>
                <dt>Why</dt>
                <dd>{item.note}</dd>
              </div>
              <div>
                <dt>Default</dt>
                <dd>{item.byDefault ? "on" : "opt-in"}</dd>
              </div>
              <div>
                <dt>Risk</dt>
                <dd data-tier={item.byDefault ? "safe" : "dangerous"}>
                  {item.byDefault ? "safe" : "dangerous"}
                </dd>
              </div>
              <div>
                <dt>Selected</dt>
                <dd>no, until you tick it</dd>
              </div>
            </dl>
          </div>
        </Panel>

        <Panel
          tab="apply · illustrative"
          icon={ShieldCheck}
          title="Checked again at apply"
          caption="Scans record each entry's filesystem identity. An entry replaced since then is refused."
        >
          <div className="sw-log" data-ui>
            <p className="sw-log-cmd">$ sweep apply --plan sweep-plan.json</p>
            <p>
              <span data-tier="safe">removed</span> engine/target
            </p>
            <p>
              <span data-tier="safe">removed</span> web/node_modules
            </p>
            <p>
              <span data-tier="dangerous">refused</span> web/.next
            </p>
            <p className="sw-log-why">replaced since the scan</p>
          </div>
        </Panel>

        <Panel
          tab="receipt"
          icon={ReceiptText}
          title="Every run ends in a receipt"
          caption="Completed, failed and unattempted items, reported separately. Stopping never undoes completed work."
        >
          <div className="sw-paper" data-ui>
            <p className="sw-paper-title">Cleanup receipt</p>
            <dl>
              <div>
                <dt>Completed</dt>
                <dd>2</dd>
              </div>
              <div>
                <dt>Failed</dt>
                <dd>1</dd>
              </div>
              <div>
                <dt>Unattempted</dt>
                <dd>0</dd>
              </div>
              <div className="sw-paper-total">
                <dt>Freed</dt>
                <dd>3.2 GiB</dd>
              </div>
            </dl>
          </div>
        </Panel>

        <Panel
          tab="guardrails"
          icon={Ban}
          title="Refusals no flag can talk past"
          caption="These hold however a run starts: terminal UI, plan file or agent."
          className="sw-panel-wide"
        >
          <table className="sw-rules" data-ui>
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">Applies to</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {REFUSAL_ROWS.map(([rule, scope, result]) => (
                <tr key={rule}>
                  <td>
                    <span className="sw-rules-box" aria-hidden="true" />
                    {rule}
                  </td>
                  <td>{scope}</td>
                  <td>
                    <span className="sw-rules-result">
                      {/* Words may wrap at phone width; a flag never splits at its hyphens. */}
                      {result.split(" ").map((word, index) => (
                        <Fragment key={word}>
                          {index > 0 ? " " : null}
                          <span className="sw-rules-word">{word}</span>
                        </Fragment>
                      ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel
          tab="trash"
          icon={Archive}
          title="Trash stays local"
          caption="Trash mode moves items into the scan target. It keeps the disk space until you clear it."
        >
          <div className="sw-tree" data-ui>
            <p>~/projects/</p>
            <p className="sw-tree-hl">└ .sweep-trash-1761400000/</p>
            <p className="sw-tree-in">├ engine/target</p>
            <p className="sw-tree-in">└ web/node_modules</p>
            <p className="sw-tree-note">3.2 GiB · still on disk</p>
          </div>
        </Panel>
      </div>
    </section>
  );
}

/* ── Speed: a race on a real tree, at real speed ───────────────────── */

const RACE_END_MS = Math.max(...RACE.runners.map((runner) => runner.ms));

/**
 * Plays the measured runs back in real time once the section is in view.
 * One rAF clock writes bar scale and counters through refs - no React render
 * per frame. Reduced motion, or no script, shows the finished race.
 */
function useRace(rootRef: React.RefObject<HTMLElement | null>) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const clocks = useRef<(HTMLSpanElement | null)[]>([]);
  const found = useRef<HTMLSpanElement | null>(null);
  const [run, setRun] = useState(0);
  const [finished, setFinished] = useState(true);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const paint = (elapsed: number) => {
      RACE.runners.forEach((runner, index) => {
        const progress = Math.min(1, elapsed / runner.ms);
        const bar = bars.current[index];
        const clock = clocks.current[index];
        // One time axis for every lane: a bar stops where its run finished, so
        // the finished race is itself the comparison.
        if (bar) bar.style.transform = `scaleX(${Math.min(elapsed, runner.ms) / RACE_END_MS})`;
        if (clock) {
          clock.textContent =
            progress >= 1
              ? `${(runner.ms / 1000).toFixed(2)} s`
              : `${(elapsed / 1000).toFixed(2)} s`;
          clock.dataset.done = String(progress >= 1);
        }
      });
      // sweep streams: results arrive from the first milliseconds, not at the end.
      const sweepMs = RACE.runners[0].ms;
      const share = Math.max(
        0,
        Math.min(1, (elapsed - RACE.firstResultMs) / (sweepMs - RACE.firstResultMs)),
      );
      if (found.current)
        found.current.textContent = Math.round(share * RACE.tree.artifacts).toLocaleString("en");
    };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paint(RACE_END_MS);
      setFinished(true);
      return;
    }
    let frame = 0;
    let started = 0;
    const tick = (now: number) => {
      started ||= now;
      const elapsed = now - started;
      paint(elapsed);
      if (elapsed < RACE_END_MS) frame = requestAnimationFrame(tick);
      else setFinished(true);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      started = 0;
      setFinished(false);
      paint(0);
      frame = requestAnimationFrame(tick);
    };
    if (run > 0) {
      start();
      return () => cancelAnimationFrame(frame);
    }
    // First run waits until the race is on screen; until then it reads finished.
    paint(RACE_END_MS);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        start();
      },
      { threshold: 0.4 },
    );
    observer.observe(root);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [rootRef, run]);

  return { bars, clocks, found, finished, replay: () => setRun((value) => value + 1) };
}

function Speed() {
  const raceRef = useRef<HTMLDivElement>(null);
  const { bars, clocks, found, finished, replay } = useRace(raceRef);
  return (
    <section className="sw-section" aria-labelledby="speed-title">
      <SectionHead id="speed-title" title="Answers before you finish reading">
        <p>
          Disk analysers show you sizes when they are done. sweep streams what it finds from the
          first milliseconds, and when it finishes you have a list of what is safe to remove, not a
          tree to search.
        </p>
      </SectionHead>
      <div className="sw-race" ref={raceRef} data-reveal>
        <div className="sw-race-head">
          <p>
            <strong>~/Projects</strong> · {RACE.tree.folders.toLocaleString("en")} folders, played
            back at real speed
          </p>
          <button type="button" className="sw-race-replay" onClick={replay} disabled={!finished}>
            <RotateCcw aria-hidden="true" />
            Replay
          </button>
        </div>
        <ol className="sw-race-lanes">
          {RACE.runners.map((runner, index) => (
            <li key={runner.id} data-runner={runner.id}>
              <span className="sw-race-name">{runner.label}</span>
              <span className="sw-race-track" aria-hidden="true">
                <span
                  className="sw-race-bar"
                  ref={(el) => {
                    bars.current[index] = el;
                  }}
                />
              </span>
              <span
                className="sw-race-clock"
                ref={(el) => {
                  clocks.current[index] = el;
                }}
              >
                {(runner.ms / 1000).toFixed(2)} s
              </span>
              <span className="sw-race-note">
                {runner.streams ? (
                  <>
                    <span
                      ref={(el) => {
                        found.current = el;
                      }}
                    >
                      {RACE.tree.artifacts.toLocaleString("en")}
                    </span>{" "}
                    artifacts found, first at {RACE.firstResultMs}
                    {"\u00a0"}ms
                  </>
                ) : (
                  runner.note
                )}
              </span>
            </li>
          ))}
        </ol>
        <p className="sw-race-method">
          Same folder, warm cache, {BENCH.cpu}; medians of repeated runs. sweep is the full CLI run;
          gdu, dust and du size every folder in the tree.{" "}
          <Link to="/docs/$" params={{ _splat: "developer/benchmarks" }}>
            How we measure
          </Link>
        </p>
      </div>
      <ul className="sw-facts">
        {BENCH_FACTS.map((fact) => (
          <li key={fact.label} data-reveal>
            <p className="sw-facts-figure">{fact.figure}</p>
            <p>{fact.label}</p>
            <p className="sw-facts-detail">{fact.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ── Keys ───────────────────────────────────────────────────────────── */

function Keys() {
  return (
    <section className="sw-section" aria-labelledby="keys-title">
      <SectionHead id="keys-title" title="Made for the terminal. Fine with a mouse.">
        <p>
          Arrows work everywhere; letters are speed aliases. Esc unwinds one layer at a time and
          never quits, so a stray key cannot cost you a review.
        </p>
      </SectionHead>
      <div className="sw-keys">
        <div className="sw-keys-tabs" data-reveal>
          <Keyboard aria-hidden="true" className="sw-keys-icon" />
          <Tabs defaultValue={KEY_GROUPS[0]!.group}>
            <TabsList>
              {KEY_GROUPS.map((group) => (
                <TabItem key={group.group} value={group.group} label={group.group} />
              ))}
            </TabsList>
            {KEY_GROUPS.map((group) => (
              <TabPanel key={group.group} value={group.group}>
                <ul className="sw-keylist">
                  {group.rows.map(([action, key]) => (
                    <li key={action}>
                      <span>{action}</span>
                      <KeyCombo keys={key} />
                    </li>
                  ))}
                </ul>
              </TabPanel>
            ))}
          </Tabs>
        </div>
        <div className="sw-statusline" data-ui data-reveal aria-label="Example statusline">
          <span className="sw-panel-tab">statusline</span>
          <p className="sw-statusline-row">
            <span className="sw-statusline-mode">FILTER</span>
            <span>/kind:node_modules &gt;100MiB !path:web</span>
            <span className="sw-statusline-end">1 of 8</span>
          </p>
          <ul className="sw-statusline-rows">
            <li>
              <span className="sw-statusline-box" aria-hidden="true" />
              <span>api/node_modules</span>
              <span>412 MiB</span>
              <span className="sw-statusline-safe">safe</span>
            </li>
          </ul>
          <p className="sw-statusline-muted">
            7 hidden by the filter. Review still names every queued artifact.
          </p>
          <p className="sw-statusline-hints">
            <span>
              <kbd>Space</kbd> toggle
            </span>
            <span>
              <kbd>s</kbd> queue safe
            </span>
            <span>
              <kbd>Esc</kbd> clear filter
            </span>
          </p>
        </div>
      </div>
    </section>
  );
}

/** "↑ ↓ or j k" → keycaps for keys, plain text for words like "or". */
const KEY_TOKEN = /^(?:[↑↓←→/]|[a-zA-Z]|F\d+|Space|Esc|Enter|Home|End|PageUp|PageDown|Ctrl\+.+)$/;
function KeyCombo({ keys }: { keys: string }) {
  return (
    <span className="sw-combo">
      {keys
        .split(" ")
        .map((token, index) =>
          KEY_TOKEN.test(token) ? (
            <kbd key={`${token}-${index}`}>{token}</kbd>
          ) : (
            <span key={`${token}-${index}`}>{token}</span>
          ),
        )}
    </span>
  );
}

/* ── Automation ─────────────────────────────────────────────────────── */

function Automation() {
  return (
    <section className="sw-section" aria-labelledby="auto-title">
      <SectionHead id="auto-title" title="Same rules for scripts and agents">
        <p>
          Plans, previews and streams go through the validated paths the terminal UI uses. Evidence
          comes first; deletion is a separate, approved step.{" "}
          <Link to="/docs/$" params={{ _splat: "users/automation" }}>
            Read the automation guide
          </Link>
        </p>
      </SectionHead>
      <div className="sw-auto">
        <div className="sw-auto-code" data-reveal>
          <Workflow aria-hidden="true" className="sw-keys-icon" />
          <Tabs defaultValue={AUTOMATION[0]!.id}>
            <TabsList>
              {AUTOMATION.map((step) => (
                <TabItem key={step.id} value={step.id} label={step.label} />
              ))}
            </TabsList>
            {AUTOMATION.map((step) => (
              <TabPanel key={step.id} value={step.id} className="sw-auto-panel">
                <pre tabIndex={0} role="region" aria-label={`${step.label} command`}>
                  <code>
                    <span className="sw-prompt">$ </span>
                    {step.command}
                  </code>
                </pre>
                <p>{step.note}</p>
              </TabPanel>
            ))}
          </Tabs>
        </div>
        <Panel
          tab="--json-stream"
          icon={Workflow}
          title="A lifecycle you can check"
          caption="Treat a nonzero exit or a missing scan_completed as incomplete."
        >
          <ol className="sw-events" data-ui>
            {STREAM_EVENTS.map((event) => (
              <li key={event}>{event}</li>
            ))}
          </ol>
        </Panel>
        <Panel
          tab="errors"
          icon={ShieldCheck}
          title="Failures stay failures"
          caption="Fatal errors end stderr with a JSON record. Only lock contention is retryable."
        >
          <table className="sw-codes" data-ui>
            <tbody>
              {ERROR_CODES.map((error) => (
                <tr key={error.code}>
                  <th scope="row">{error.code}</th>
                  <td>{error.meaning}</td>
                  <td data-retry={error.retry}>{error.retry ? "retry" : "stop"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      </div>
    </section>
  );
}

/* ── Start: the sentence with a blank, on a textured band ───────────── */

function Start() {
  const [path, setPath] = useState("~/projects");
  const command = `bunx @kitsunekode/sweep ui ${path.trim() || "."}`;
  const [copied, copy] = useCopy(command);
  return (
    <section className="sw-start" aria-labelledby="start-title">
      <form
        className="sw-start-form"
        data-reveal
        onSubmit={(event) => {
          event.preventDefault();
          void copy();
        }}
      >
        <h2 id="start-title" className="sr-only">
          Point sweep at your projects and copy the first scan.
        </h2>
        <p className="sw-start-line">
          Point sweep at{" "}
          <input
            aria-label="Folder to scan"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            spellCheck={false}
            autoCapitalize="off"
          />{" "}
          and <button type="submit">{copied ? "copied" : "copy"}</button>
        </p>
        <p className="sw-start-note" aria-live="polite">
          {copied ? "Copied " : "Copies "}
          <code>{command}</code>. Scanning changes nothing; the queue starts empty.
        </p>
      </form>
      <div className="sw-install" data-reveal>
        <p>Or install it for good</p>
        <Tabs defaultValue={INSTALL[0]!.id}>
          <TabsList>
            {INSTALL.map((method) => (
              <TabItem key={method.id} value={method.id} label={method.label} />
            ))}
          </TabsList>
          {INSTALL.map((method) => (
            <TabPanel key={method.id} value={method.id} className="sw-install-panel">
              {method.badge ? <p className="sw-install-badge">{method.badge}</p> : null}
              <InputCopy value={method.command} label={`${method.label} install command`} />
            </TabPanel>
          ))}
        </Tabs>
      </div>
    </section>
  );
}

/**
 * Staggered entrances. Content is visible without script; below-the-fold
 * parts are hidden only once this runs, then revealed once on entry.
 */
function useReveal(rootRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (!("IntersectionObserver" in window)) return;
    const parts = [...root.querySelectorAll<HTMLElement>("[data-reveal]")];
    const pending = parts.filter((el) => el.getBoundingClientRect().top > innerHeight * 0.9);
    for (const el of pending) el.dataset.reveal = "wait";
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          const siblings = pending.filter((p) => p.parentElement === el.parentElement);
          // Large items: 80ms steps, capped so the last one is never late.
          el.style.setProperty("--d", `${Math.min(3, Math.max(0, siblings.indexOf(el))) * 80}ms`);
          el.dataset.reveal = "in";
          observer.unobserve(el);
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    for (const el of pending) observer.observe(el);
    return () => observer.disconnect();
  }, [rootRef]);
}

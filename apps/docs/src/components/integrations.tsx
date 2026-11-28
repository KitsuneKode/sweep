import { Link } from "@tanstack/react-router";
import { ArrowRight, Bot, PanelTop, ShieldCheck, Workflow } from "lucide-react";
import { SiteFooter, SiteHeader } from "./site-chrome";

const widgetKeys = [
  "widgetSchemaVersion",
  "readOnly",
  "view",
  "supportedViews",
  "targetDir",
  "disk",
  "projectsSummary",
  "byCost",
  "suggestion",
  "receipt",
  "space",
  "error",
];

export function Integrations() {
  return (
    <div className="sw integration-page">
      <SiteHeader />
      <main id="main-content" tabIndex={-1} className="sw-frame">
        <section className="integration-hero" aria-labelledby="integrations-title">
          <p className="integration-kicker">Integrations</p>
          <h1 id="integrations-title">Panels, agents, and CI stay read-only until you approve.</h1>
          <p>
            sweep exposes structured scan, inspect, apply, and widget contracts. Integrations can
            render evidence and request review, but they never send arbitrary shell commands through
            the widget contract.
          </p>
        </section>

        <section className="integration-grid" aria-label="Integration types">
          <article className="integration-card integration-card-wide">
            <div className="integration-card-head">
              <PanelTop aria-hidden="true" />
              <h2>Kuwai island</h2>
              <span>0.6.0</span>
            </div>
            <p>
              The recommended Kuwai panel is a thin host for <code>sweep widget --json</code>. The
              CLI owns scanning, classification, sizing, guarded state, and receipt interpretation.
              The panel renders the contract and sends closed intents such as{" "}
              <code>review_projects</code>; it does not duplicate cleanup policy or execute command
              strings.
            </p>
            <div className="integration-terminal" data-ui>
              <p>$ sweep widget --json</p>
              <p>{`{ "widgetSchemaVersion": 1, "readOnly": true, "view": "projects" }`}</p>
            </div>
            <ul className="integration-key-list" aria-label="Widget contract fields">
              {widgetKeys.map((key) => (
                <li key={key}>
                  <code>{key}</code>
                </li>
              ))}
            </ul>
            <p className="integration-note">
              Planned cache and receipt files are <code>$XDG_CACHE_HOME/sweep/widget-v1.json</code>,{" "}
              <code>$XDG_RUNTIME_DIR/sweep/active-apply.json</code>, and{" "}
              <code>$XDG_STATE_HOME/sweep/last-receipt.json</code>. The widget contract is a 0.6.0
              feature and is not available in 0.5.x releases.
            </p>
          </article>

          <article className="integration-card">
            <div className="integration-card-head">
              <Bot aria-hidden="true" />
              <h2>JSON automation</h2>
            </div>
            <p>
              Agents gather evidence with scan, inspect, doctor, and dry-run apply. Approval names
              the exact target and candidate IDs. A missing final report is unknown, never success.
            </p>
            <pre
              tabIndex={0}
              role="region"
              aria-label="JSON automation commands"
            >{`sweep scan . --json > sweep-plan.json
sweep inspect --plan sweep-plan.json --json
sweep apply --plan sweep-plan.json --dry-run --json`}</pre>
            <Link to="/docs/$" params={{ _splat: "users/automation" }}>
              Read the automation contract <ArrowRight aria-hidden="true" />
            </Link>
          </article>

          <article className="integration-card">
            <div className="integration-card-head">
              <Workflow aria-hidden="true" />
              <h2>CI usage</h2>
            </div>
            <p>
              CI can scan and upload a plan as evidence. Keep deletion out of unattended jobs unless
              a human reviewed that exact plan and explicitly authorized the apply step.
            </p>
            <pre
              tabIndex={0}
              role="region"
              aria-label="CI workflow steps"
            >{`- run: npm install -g @kitsunekode/sweep
- run: sweep scan . --json > sweep-plan.json
- run: sweep inspect --plan sweep-plan.json --json
- uses: actions/upload-artifact@v4
  with:
    name: sweep-plan
    path: sweep-plan.json`}</pre>
          </article>

          <article className="integration-card">
            <div className="integration-card-head">
              <ShieldCheck aria-hidden="true" />
              <h2>Boundaries</h2>
            </div>
            <p>
              The public docs site does not run cleanup, expose local paths, or accept arbitrary
              scan targets. Structured output is evidence. Refusals are not prompts to widen the
              target, remove a lock, or bypass tracked-state checks.
            </p>
          </article>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

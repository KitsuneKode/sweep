import { Link } from "@tanstack/react-router";
import { ThemeSwitch } from "fumadocs-ui/layouts/shared/slots/theme-switch";
import { Menu, X } from "lucide-react";
import { useEffect, useState } from "react";

export function SweepWordmark({ className = "" }: { className?: string }) {
  return (
    <Link to="/" className={`site-wordmark ${className}`} aria-label="Sweep home">
      <span className="site-wordmark-mark" aria-hidden="true" />
      <span>sweep</span>
    </Link>
  );
}

function PrimaryLinks({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <>
      <Link to="/docs/$" params={{ _splat: "users/getting-started" }} onClick={onNavigate}>
        Docs
      </Link>
      <Link to="/docs/$" params={{ _splat: "users/safety" }} onClick={onNavigate}>
        Safety
      </Link>
      <Link to="/docs/$" params={{ _splat: "users/automation" }} onClick={onNavigate}>
        Automation
      </Link>
      <Link to="/integrations" onClick={onNavigate}>
        Integrations
      </Link>
      <Link to="/docs/$" params={{ _splat: "developer/benchmarks" }} onClick={onNavigate}>
        Benchmarks
      </Link>
    </>
  );
}

export function SiteHeader() {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const desktop = matchMedia("(min-width: 761px)");
    desktop.addEventListener("change", close);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      desktop.removeEventListener("change", close);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const closeMenu = () => setMenuOpen(false);
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <SweepWordmark />
        <nav className="site-nav" aria-label="Primary">
          <PrimaryLinks />
        </nav>
        <div className="site-header-actions">
          <button
            type="button"
            className="site-menu-button"
            aria-label={menuOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={menuOpen}
            aria-controls="site-mobile-nav"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
          </button>
          <ThemeSwitch className="site-theme-switch" />
          <a href="https://github.com/KitsuneKode/sweep">GitHub</a>
          <Link
            to="/docs/$"
            params={{ _splat: "users/getting-started" }}
            className="site-install-link"
          >
            Install
          </Link>
        </div>
      </div>
      {menuOpen ? (
        <nav id="site-mobile-nav" className="site-mobile-nav" aria-label="Primary mobile">
          <PrimaryLinks onNavigate={closeMenu} />
        </nav>
      ) : null}
    </header>
  );
}

const footerColumns: { title: string; links: [string, string][] }[] = [
  {
    title: "Use",
    links: [
      ["Getting started", "users/getting-started"],
      ["Terminal UI", "users/terminal-ui"],
      ["Safety and trash", "users/safety"],
      ["Automation", "users/automation"],
    ],
  },
  {
    title: "Reference",
    links: [
      ["Commands", "users/commands"],
      ["Configuration", "users/configuration"],
      ["Platforms", "users/platforms"],
      ["Troubleshooting", "users/troubleshooting"],
    ],
  },
  {
    title: "Project",
    links: [
      ["Architecture", "developer/architecture"],
      ["Benchmarks", "developer/benchmarks"],
      ["Contributing", "developer/contributing"],
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="site-footer-brand">
          <SweepWordmark />
          <p>Find build artifacts. Remove only what you choose.</p>
        </div>
        <nav className="site-footer-grid" aria-label="Footer">
          {footerColumns.map((column) => (
            <section key={column.title} className="site-footer-column">
              <h2>{column.title}</h2>
              <ul>
                {column.links.map(([label, splat]) => (
                  <li key={splat}>
                    <Link to="/docs/$" params={{ _splat: splat }}>
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <section className="site-footer-column">
            <h2>Elsewhere</h2>
            <ul>
              <li>
                <Link to="/integrations">Integrations</Link>
              </li>
              <li>
                <a href="https://github.com/KitsuneKode/sweep">GitHub</a>
              </li>
              <li>
                <a href="https://www.npmjs.com/package/@kitsunekode/sweep">npm</a>
              </li>
              <li>
                <a href="/llms.txt">llms.txt</a>
              </li>
            </ul>
          </section>
        </nav>
        <div className="site-footer-bottom">
          <p>MIT license · KitsuneKode</p>
          <a href="#main-content">Back to top</a>
        </div>
      </div>
    </footer>
  );
}

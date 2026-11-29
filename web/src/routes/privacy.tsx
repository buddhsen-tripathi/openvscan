import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import Link from "@/components/AppLink";
import Footer from "@/components/Footer";
import { Container } from "@/components/landing/primitives";
import Navbar from "@/components/Navbar";
import { REPO_URL } from "@/components/site";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy · OpenVScan" },
      {
        name: "description",
        content:
          "What the hosted OpenVScan service stores, which providers process it, and how to delete it.",
      },
    ],
  }),
  component: PrivacyPage,
});

const UPDATED = "28 November 2026";

/** Companies that process data for the hosted service at openvscan.com. */
const SUBPROCESSORS: {
  name: string;
  entity: string;
  logo: string;
  purpose: string;
  services: { label: string; href: string }[];
  data: string;
  privacy: string;
}[] = [
  {
    name: "Cloudflare",
    entity: "Cloudflare, Inc.",
    logo: "cloudflare.svg",
    purpose:
      "Hosting: the web app and review engine, the database, file storage, the review sandboxes and request logs.",
    services: [
      { label: "Workers", href: "https://developers.cloudflare.com/workers/" },
      {
        label: "Workflows",
        href: "https://developers.cloudflare.com/workflows/",
      },
      { label: "D1", href: "https://developers.cloudflare.com/d1/" },
      { label: "R2", href: "https://developers.cloudflare.com/r2/" },
      {
        label: "Containers",
        href: "https://developers.cloudflare.com/containers/",
      },
    ],
    data: "Everything listed on this page. Repository code only inside a run's sandbox, which is destroyed when the run ends.",
    privacy: "https://www.cloudflare.com/privacypolicy/",
  },
  {
    name: "WorkOS",
    entity: "WorkOS, Inc.",
    logo: "workos.svg",
    purpose:
      "Sign-in and accounts: passwords, GitHub sign-in, sessions, and the verification and password-reset emails.",
    services: [
      { label: "AuthKit", href: "https://workos.com/docs/authkit" },
      {
        label: "User Management",
        href: "https://workos.com/docs/user-management",
      },
    ],
    data: "Name, email address, sign-in method, session and IP address.",
    privacy: "https://workos.com/privacy",
  },
  {
    name: "OSV.dev",
    entity: "Google LLC",
    logo: "google.svg",
    purpose:
      "Vulnerability lookups by OSV-Scanner during a review's scan step.",
    services: [
      { label: "OSV API", href: "https://google.github.io/osv.dev/api/" },
    ],
    data: "Package names and versions from your lockfiles. No source code.",
    privacy: "https://policies.google.com/privacy",
  },
];

/** Services you connect yourself. They act on your behalf, under your account with them. */
const YOUR_SERVICES: { name: string; data: string }[] = [
  {
    name: "GitHub",
    data: "The GitHub App reads the repositories you install it on and the pull requests it reviews, and posts a check run, review comments and a summary comment. What it may access is set by the permissions you grant on install.",
  },
  {
    name: "Your AI provider (Anthropic, OpenAI or Cursor)",
    data: "If you turn on the AI reviewer, your own Claude Code, Codex or Cursor credential sends the pull request's diff, the scanner findings and the files the agent reads to that provider, under your account and its terms. OpenVScan does not send code to any model provider on its own account.",
  },
  {
    name: "Daytona",
    data: "Only if you add your own Daytona API key: checkout and scanners then run in your Daytona account, so your code is processed there under your agreement with Daytona.",
  },
];

function PrivacyPage() {
  return (
    <div className="paper min-h-screen overflow-x-clip bg-paper font-sans text-ink">
      <Navbar />
      <main className="pt-[120px] pb-28 sm:pt-[150px]">
        <Container className="max-w-[820px]">
          <h1 className="font-editorial text-[46px] leading-[1.02] text-ink sm:text-[62px]">
            Privacy
          </h1>
          <p className="mt-3 font-mono text-[12px] tracking-[0.04em] text-pebble">
            Last updated {UPDATED}
          </p>
          <p className="mt-6 text-[17px] leading-[1.65] text-stone">
            This page covers the hosted service at openvscan.com. If you run
            OpenVScan yourself, your data stays on your own Cloudflare account
            and none of this applies.
          </p>

          <Section title="Who runs it">
            <p>
              The hosted service is run by the OpenVScan open-source project.
              The code that handles your data is public in{" "}
              <A href={REPO_URL}>our repository</A>. For questions or requests,{" "}
              <A href={`${REPO_URL}/issues`}>open an issue</A>, or for anything
              you don&apos;t want public,{" "}
              <A href={`${REPO_URL}/security/advisories/new`}>
                send a private security advisory
              </A>
              .
            </p>
          </Section>

          <Section title="What we store">
            <ul className="list-disc space-y-2.5 pl-5">
              <li>
                <b>Your account:</b> name, email address and profile picture
                from WorkOS or GitHub, and the GitHub account you link.
              </li>
              <li>
                <b>Your repositories:</b> the GitHub installations and
                repositories you connect, and their review settings and review
                skills.
              </li>
              <li>
                <b>Reviews:</b> for each run, the pull request&apos;s title,
                author, branches and commit, the diff, the scanners&apos; raw
                output, the findings (file paths, line numbers, descriptions and
                suggested fixes, which can quote your code), the AI&apos;s
                summary and the run log.
              </li>
              <li>
                <b>Repository memory</b>, if you turn it on for a repository: a
                history of its findings (rule, file path, severity, the pull
                requests that reported them and whether a merge fixed them), and
                short notes on how its code works with the files and lines they
                rest on. Notes are written by you, by OpenVScan from its own
                records, or proposed by your AI agent from merged pull requests
                you pick or, if you turn it on, every merged pull request.
                Turning memory on also replays the past year of reviews
                OpenVScan already stored. No source code is stored.
              </li>
              <li>
                <b>Credentials:</b> your AI and Daytona keys, and the GitHub
                tokens from linking your account, encrypted with AES-GCM. They
                are decrypted only to run your reviews and are never placed in a
                sandbox; the AI agent gets a placeholder that is swapped for the
                real key at the network edge.
              </li>
            </ul>
            <p>
              Your repository is checked out into a sandbox for each run, and
              the sandbox is destroyed when the run ends. We don&apos;t keep a
              copy of your code outside the items above, and we don&apos;t use
              it, or anything else here, to train models.
            </p>
          </Section>

          <Section title="Subprocessors">
            <p>
              These companies process data for the hosted service. We&apos;ll
              update this list before adding a new one.
            </p>
            <div className="mt-2 overflow-hidden rounded-[12px] border border-rule bg-chalk">
              {SUBPROCESSORS.map((s) => (
                <div
                  key={s.name}
                  className="grid gap-3 border-b border-rule px-5 py-5 last:border-b-0 sm:grid-cols-[180px_minmax(0,1fr)] sm:gap-6"
                >
                  <div className="flex items-start gap-3">
                    <img
                      src={`/logos/${s.logo}`}
                      alt=""
                      width={24}
                      height={24}
                      className="mt-0.5 size-6 shrink-0 object-contain"
                    />
                    <div className="min-w-0">
                      <div className="text-[15px] font-medium text-ink">
                        {s.name}
                      </div>
                      <div className="text-[12.5px] text-pebble">
                        {s.entity}
                      </div>
                    </div>
                  </div>
                  <div className="space-y-2 text-[14.5px] leading-[1.6]">
                    <p className="text-ink-2">{s.purpose}</p>
                    <p className="text-[13.5px] text-stone">
                      {s.services.map((v, i) => (
                        <span key={v.label}>
                          {i > 0 && (
                            <span className="px-1.5 text-pebble">·</span>
                          )}
                          <A href={v.href}>{v.label}</A>
                        </span>
                      ))}
                    </p>
                    <p className="text-stone">
                      <span className="text-pebble">Data: </span>
                      {s.data}
                    </p>
                    <p className="text-[13.5px]">
                      <A href={s.privacy}>{s.name} privacy policy ↗</A>
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </Section>

          <Section title="Services you connect">
            <p>
              These aren&apos;t our subprocessors: you connect them with your
              own account, and they act under your agreement with them.
            </p>
            <ul className="list-disc space-y-2.5 pl-5">
              {YOUR_SERVICES.map((s) => (
                <li key={s.name}>
                  <b>{s.name}:</b> {s.data}
                </li>
              ))}
            </ul>
          </Section>

          <Section title="How long we keep it">
            <p>
              Reviews, findings, logs and stored diffs are kept while the
              repository is connected, so you can look back at past reviews.
              They are deleted when you remove the repository from the GitHub
              App, uninstall the app, or delete your account. Deleting your
              account also deletes your credentials, settings and review skills,
              and your WorkOS user. Cloudflare&apos;s request logs expire on
              Cloudflare&apos;s own schedule.
            </p>
            <p>
              Delete your account from{" "}
              <Link
                href="/dashboard/settings"
                className="link-underline text-ink"
              >
                Settings
              </Link>
              .
            </p>
          </Section>

          <Section title="Cookies">
            <p>
              Only the ones sign-in needs: an encrypted session cookie, and
              short-lived cookies while you sign in or verify your email. No
              analytics, advertising or tracking cookies, and no third-party
              scripts.
            </p>
          </Section>

          <Section title="Your rights">
            <p>
              You can see your data in the dashboard, export your findings
              through the MCP server or the GitHub checks, correct your profile
              in Settings, and delete everything by deleting your account. For
              anything else, contact us as described above.
            </p>
          </Section>
        </Container>
      </main>
      <Footer />
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-14">
      <h2 className="font-editorial text-[30px] leading-tight text-ink sm:text-[34px]">
        {title}
      </h2>
      <div className="mt-4 space-y-4 text-[16px] leading-[1.7] text-ink-2 [&_b]:font-medium [&_b]:text-ink">
        {children}
      </div>
    </section>
  );
}

function A({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="link-underline text-ink"
    >
      {children}
    </a>
  );
}

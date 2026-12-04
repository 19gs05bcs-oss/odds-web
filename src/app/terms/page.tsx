import type { Metadata } from "next";
import { SiteHeader } from "@/components/SiteHeader";

export const metadata: Metadata = {
  title: "Terms of Use",
  description:
    "OddsVig terms of use: eligibility, acceptable use, no automated data extraction, subscriptions and disclaimers.",
  alternates: { canonical: "/terms" },
};

const UPDATED = "December 2026";

export default function TermsPage() {
  return (
    <>
      <SiteHeader />
      <main className="shell" style={{ maxWidth: "46rem", padding: "3rem 0 4rem", lineHeight: 1.65 }}>
        <h1 style={{ fontFamily: "var(--font-display)", marginBottom: "0.25rem" }}>Terms of Use</h1>
        <p style={{ color: "var(--ink-faint)", marginTop: 0 }}>Last updated: {UPDATED}</p>

        <h2>1. What OddsVig is</h2>
        <p>
          OddsVig is a data and statistics tool that lets you compare historical odds data across
          past matches. OddsVig does not accept bets, does not operate any betting or gambling
          service, and does not sell wagers. Nothing on this site is betting, financial or
          investment advice, and past results do not predict future outcomes.
        </p>

        <h2>2. Eligibility</h2>
        <p>
          You must be at least 18 years old (or the age of majority where you live, if higher) to
          use OddsVig. You are responsible for making sure that your use of the service is lawful
          in your country or region.
        </p>

        <h2>3. Accounts and subscriptions</h2>
        <p>
          Paid access is provided per account for your own use and may not be shared. Payments and
          renewals are processed by our payment provider, Dodo Payments. Plan limits (such as
          daily searches and criteria per search) apply as described on the pricing section of the
          site.
        </p>

        <h2>4. Acceptable use</h2>
        <p>You agree not to:</p>
        <ul>
          <li>
            use scripts, bots, scrapers or any automated means to access, copy or extract data,
            including by calling our API endpoints outside the normal use of the website;
          </li>
          <li>
            copy, redistribute, resell, republish or build a competing product or dataset from
            OddsVig data, in whole or in substantial part;
          </li>
          <li>share your account or login details, or use another person&apos;s account;</li>
          <li>
            attempt to bypass or exceed plan limits, rate limits, authentication or any other
            technical protection;
          </li>
          <li>interfere with the operation or security of the service.</li>
        </ul>
        <p>
          We may suspend or terminate access, without prior notice, for accounts that violate this
          section, and may take further legal action where appropriate.
        </p>

        <h2>5. Data and third-party names</h2>
        <p>
          Data is provided for informational purposes only, &quot;as is&quot;, without any warranty
          of accuracy, completeness or availability. Bookmaker and data-source names appear only to
          identify where odds originate. OddsVig is not affiliated with, sponsored by or endorsed by
          any bookmaker or data provider.
        </p>

        <h2>6. Limitation of liability</h2>
        <p>
          To the maximum extent permitted by law, OddsVig is not liable for any loss arising from
          your use of, or reliance on, the service or its data. You use OddsVig at your own risk.
        </p>

        <h2>7. Changes</h2>
        <p>
          We may update these terms from time to time. Continued use of the service after an update
          means you accept the revised terms.
        </p>
      </main>
    </>
  );
}

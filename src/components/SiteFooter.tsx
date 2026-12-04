import Link from "next/link";
import styles from "./SiteFooter.module.css";

export function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className="shell">
        <p className={styles.age}>
          <strong>18+</strong> This site is intended for users aged 18 or older.
        </p>
        <p className={styles.text}>
          OddsVig is a data and statistics tool. It does not accept bets, operate any betting or
          gambling service, or sell wagers. All content is historical odds data and statistical
          analysis for informational purposes only. It is not betting, financial or investment
          advice, and past results do not predict future outcomes.
        </p>
        <p className={styles.text}>
          Bookmaker names appear only to identify the source of odds data. OddsVig is not
          affiliated with, sponsored by or endorsed by any bookmaker or data provider. You are
          responsible for complying with the laws of your own country or region.
        </p>
        <p className={styles.copy}>
          &copy; {new Date().getFullYear()} OddsVig · <Link href="/terms">Terms of Use</Link>
        </p>
      </div>
    </footer>
  );
}

import { Link } from '@tensorsquare/shell';
import { Badge, Icon } from '@tensorsquare/ui';
import { DESTINATIONS } from '../destinations';

/** TensorBank's own screens, as its sidebar names them (bank-destinations.json). */
const BANK_SCREENS = DESTINATIONS.filter((d) => d.app === 'bank' && d.kind === 'screen').map((d) => d.label);

/**
 * TensorBank's place on a Square without it (the Square answers /bank only while no TensorBank is installed; once it is,
 * /bank is the Bank's own app). It reads as TensorBank's: its name, what it would hold, how it gets installed, and the
 * way back to TensorSquare, to where the owner left it. The place asked for (its Library, say) is named, as the place
 * line names it ("TensorBank › Library").
 */
export function BankPlaceholder({ back, place }: { back: string; place?: string }) {
  return (
    <div className="page bank-absent">
      <header className="page-head">
        <div>
          <h1>TensorBank</h1>
          <p className="muted bank-absent-sub">
            Your memory bank, the second app beside your Square. <Badge tone="warn">Not installed here</Badge>
          </p>
          {place ? <p className="muted small bank-absent-place">Its {place} opens here once TensorBank is installed.</p> : null}
        </div>
      </header>
      <section className="card bank-absent-card" aria-labelledby="bank-absent-what">
        <div className="bank-absent-icon" aria-hidden="true">
          <Icon name="database" size={20} />
        </div>
        <div className="bank-absent-text">
          <h2 id="bank-absent-what">What it would hold</h2>
          <p>
            What you and your agents should remember: notes, documents, conversations, AI summaries and the memories your agents save, searchable and cited, on this server only. Its own
            places ({BANK_SCREENS.slice(0, 6).join(', ')}…) would open here.
          </p>
          <h2>How it gets installed</h2>
          <p>
            Run the Square’s installer again on its server (<code>deploy/install.sh</code>): it sets TensorBank up beside the Square, with the same sign-in. The TensorBank switch at the top
            then opens it.
          </p>
          <div className="bank-absent-actions">
            <Link to={back} className="btn btn-primary btn-md">
              Back to TensorSquare
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}

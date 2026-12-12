import { Badge, Empty, type IconName } from '@tensorsquare/ui';

/** A screen whose build round hasn't come yet: says what it will do and when, rather than looking broken. */
export function Placeholder({ title, icon, text, build }: { title: string; icon: IconName; text: string; build?: string }) {
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          {build ? <Badge tone="info">Arrives in {build}</Badge> : null}
        </div>
      </div>
      <Empty icon={icon} title={build ? `${title} is on its way` : title}>
        {text}
      </Empty>
    </div>
  );
}

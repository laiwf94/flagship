import { useEffect, useState } from 'react';
import { api, type SdkInstance, type SdkInstanceList } from '../api';
import { Badge, Button, EmptyState, ErrorState, Loading, Segmented } from '../components/ui';
import { fullDate, timeAgo } from '../format';
import { useResource } from '../hooks';
import { useScope } from './Layout';

type View = 'all' | 'attention' | 'stale';

/** How often the list reloads on its own while the page is open. */
export const SDK_REFRESH_MS = 30_000;

const SDK_NAMES: Record<string, string> = {
  node: 'Node',
  browser: 'Browser',
  edge: 'Edge',
  go: 'Go',
  react: 'React',
};

const sdkName = (sdk: string) => SDK_NAMES[sdk] ?? sdk;

/** Stale, lagging behind the ruleset, or running an older SDK. */
export const needsAttention = (i: SdkInstance) =>
  i.state === 'stale' || i.rulesetLagging || i.sdkOutdated;

function rulesetText(i: SdkInstance): string {
  if (i.rulesetVersion === null) return 'No ruleset yet';
  if (i.rulesetBehind === 0) return `v${i.rulesetVersion}, current`;
  return `v${i.rulesetVersion}, ${i.rulesetBehind} behind`;
}

function InstanceRow({ i, latest }: { i: SdkInstance; latest: SdkInstanceList['latestVersions'] }) {
  const newest = latest[i.sdk];
  return (
    <li className="row sdk-row">
      <span className="row-title">
        <strong>
          {sdkName(i.sdk)} {i.version}
        </strong>
        <span className="muted small">
          {[i.runtime, i.connection === 'stream' ? 'Streaming' : 'Polling']
            .filter(Boolean)
            .join(' · ')}
        </span>
        <span className="mono muted small" title={`Instance ${i.id}`}>
          {i.id}
        </span>
      </span>
      <span className="row-meta hide-narrow">
        <Badge tone={i.keyKind === 'server' ? 'warning' : 'info'}>
          {i.keyKind === 'server' ? 'Server key' : 'Client key'}
        </Badge>
      </span>
      <span className="row-meta">
        <span className={i.rulesetLagging ? 'text-warning' : undefined}>{rulesetText(i)}</span>
        <br />
        <span title={fullDate(i.lastSeenAt)}>Seen {timeAgo(i.lastSeenAt)}</span>
      </span>
      <span className="badges">
        {i.state === 'connected' ? (
          <Badge tone="success">Connected</Badge>
        ) : (
          <Badge tone="neutral">Stale</Badge>
        )}
        {i.rulesetLagging && <Badge tone="warning">Lagging</Badge>}
        {i.sdkOutdated && (
          <Badge tone="warning">
            Outdated{newest !== undefined ? `, ${newest} available` : ''}
          </Badge>
        )}
      </span>
    </li>
  );
}

/**
 * The SDK clients that report to this environment, from their heartbeats:
 * which are connected, which have gone quiet, which still evaluate an older
 * ruleset and which run an older SDK than the rest.
 */
export function SdkInstances() {
  const { project, env } = useScope();
  const envName = project.environments.find((e) => e.key === env)?.name ?? env;
  const list = useResource(
    () => api.sdkInstances(project.key, env),
    `${project.key}/${env}/sdk-instances`,
  );
  const [view, setView] = useState<View>('all');
  const { reload } = list;
  useEffect(() => {
    const timer = setInterval(reload, SDK_REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [reload]);

  const data = list.data;
  const shown =
    data === undefined
      ? []
      : data.instances.filter((i) =>
          view === 'all' ? true : view === 'stale' ? i.state === 'stale' : needsAttention(i),
        );
  const attention = data?.instances.filter(needsAttention).length ?? 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Connected SDKs</h1>
          <p className="muted">
            Apps reporting to {envName}, from the heartbeats their SDKs send. An instance is stale
            once it has missed three heartbeats.
          </p>
        </div>
        <Button icon="restore" onClick={reload} busy={list.loading && data !== undefined}>
          Refresh
        </Button>
      </div>
      {list.error !== undefined ? (
        <ErrorState message={list.error.message} onRetry={reload} />
      ) : data === undefined ? (
        <Loading label="Loading SDK instances" />
      ) : data.instances.length === 0 ? (
        <EmptyState icon="plug" title="No SDKs have reported yet">
          SDKs send a heartbeat when they start and then every minute. Connect an app with a key
          from Settings and it shows up here.
        </EmptyState>
      ) : (
        <>
          <dl className="sdk-summary" aria-label="Summary">
            <div>
              <dt>Connected</dt>
              <dd>{data.summary.connected}</dd>
            </div>
            <div>
              <dt>Stale</dt>
              <dd>{data.summary.stale}</dd>
            </div>
            <div>
              <dt>Lagging</dt>
              <dd>{data.summary.rulesetLagging}</dd>
            </div>
            <div>
              <dt>Outdated</dt>
              <dd>{data.summary.sdkOutdated}</dd>
            </div>
            <div>
              <dt>Ruleset</dt>
              <dd>v{data.rulesetVersion}</dd>
            </div>
          </dl>
          <div className="view-switch">
            <Segmented
              label="Show"
              value={view}
              options={[
                { value: 'all', label: `All (${data.instances.length})` },
                { value: 'attention', label: `Needs attention (${attention})` },
                { value: 'stale', label: `Stale (${data.summary.stale})` },
              ]}
              onChange={setView}
            />
          </div>
          {shown.length === 0 ? (
            <EmptyState icon="check" title="Nothing here">
              {view === 'stale'
                ? 'Every instance has sent a heartbeat recently.'
                : 'Every instance is connected, current and on the newest SDK.'}
            </EmptyState>
          ) : (
            <ul className="rows" aria-label="SDK instances">
              {shown.map((i) => (
                <InstanceRow key={i.id} i={i} latest={data.latestVersions} />
              ))}
            </ul>
          )}
          {data.truncated && (
            <p className="muted small">
              Showing the {data.instances.length} most recently seen instances; older ones are left
              out.
            </p>
          )}
        </>
      )}
    </div>
  );
}

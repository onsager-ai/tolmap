import type { Meta } from '@storybook/react-vite';
import { FreshnessStatus } from '../src/components/SnapshotFreshnessNote';
import type { SnapshotFreshness } from '../../bindings/SnapshotFreshness';
import { setHost } from './host';
import { applyThemeChoice } from '../src/lib/theme';
const meta = {
  title: 'Tolmap/Snapshot freshness',
  component: FreshnessStatus,
  loaders: [({ globals }) => {
    delete document.documentElement.dataset.visualReady;
    setHost(globals.host);
    applyThemeChoice(globals.theme);
    return {};
  }],
} satisfies Meta<typeof FreshnessStatus>;
export default meta;
const base: SnapshotFreshness = { indexed_commit: '1234567890abcdef', requested_commit: 'abcdef0123456789', state: 'queued', failure_reason: null, failure_code: null, retryable: false, job_id: null, commits_behind: null, snapshot_age_seconds: null };
const story = (state: SnapshotFreshness['state'], value: SnapshotFreshness) => ({
  args: { value },
  play: async () => { document.documentElement.dataset.visualReady = `freshness-${state}`; },
});
export const Queued = story('queued', base);
export const Indexing = story('indexing', { ...base, state: 'indexing' });
export const Failed = story('failed', { ...base, state: 'failed', failure_reason: 'Worker stopped; the saved snapshot is available.', retryable: true });
export const Stale = story('stale', { ...base, state: 'stale', commits_behind: 8, snapshot_age_seconds: 7200 });
export const Unknown = story('unknown', { ...base, state: 'unknown', requested_commit: null, snapshot_age_seconds: 7200 });
export const Complete = story('complete', { ...base, state: 'complete', requested_commit: base.indexed_commit });

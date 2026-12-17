import { useState } from 'react';
import { Badge } from '@databricks/appkit-ui/react';
import type { AppConfig } from './ShareGraph';
import { ShareGraph } from './ShareGraph';
import type { AppGovernance } from '../lib/governance';
import { useJson } from '../lib/governance';

export function GovernancePage() {
  // Bumped after every remediation so all queries (and the share settings) re-read live state.
  const [nonce, setNonce] = useState(() => String(Date.now()));
  const appGov = useJson<AppGovernance>('/api/app-governance');
  const scope = useJson<AppConfig>('/api/config');
  const viewer = appGov.data?.viewer.email ?? '';

  return (
    <div className="max-w-[1800px] mx-auto px-4 py-4 md:px-6 space-y-4">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-foreground mr-1">Customs</h1>
        <span className="text-muted-foreground mr-2">what crosses the Delta Sharing boundary, and who let it</span>
        {viewer && <Badge variant="secondary">Viewing as {viewer}</Badge>}
        {scope.data?.readOnly && <Badge variant="outline">Read-only: fixes are off</Badge>}
      </header>

      {scope.data ? (
        <ShareGraph nonce={nonce} scope={scope.data} onChanged={() => setNonce(String(Date.now()))} />
      ) : scope.error ? (
        <p className="text-sm text-destructive">Could not read the app configuration: {scope.error}</p>
      ) : (
        <p className="text-sm text-muted-foreground">Loading...</p>
      )}

      <footer className="text-xs text-muted-foreground">
        Live from Unity Catalog system.information_schema, queried as the signed-in user. Recipient tokens are never read.
      </footer>
    </div>
  );
}

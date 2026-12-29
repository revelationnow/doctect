import React, { useCallback, useEffect, useState } from 'react';
import { api, whenSignedOut } from './api';
import { Browse } from './screens/Browse';
import { Pair } from './screens/Pair';
import { Planner } from './screens/Planner';
import { Sent } from './screens/Sent';
import { Setup } from './screens/Setup';
import { SignIn } from './screens/SignIn';
import { messageOf, Problem } from './ui';

export interface Tablet { paired: boolean; model: string | null }

const useHash = () => {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const update = () => { setHash(window.location.hash); window.scrollTo?.(0, 0); };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return hash;
};

export function App() {
  const [session, setSession] = useState<{ needsSetup: boolean; signedIn: boolean }>(), [tablet, setTablet] = useState<Tablet>();
  const [problem, setProblem] = useState('');
  const hash = useHash();

  const refresh = useCallback(async () => {
    try {
      const next = await api.session();
      if (next.signedIn) setTablet(await api.tablet());
      setSession(next); setProblem('');
    } catch (error) { setProblem(messageOf(error)); }
  }, []);
  useEffect(() => {
    whenSignedOut(() => setSession({ needsSetup: false, signedIn: false }));
    void refresh();
  }, [refresh]);

  if (problem) return <Frame><Problem>{problem}</Problem><button onClick={() => { void refresh(); }}>Try again</button></Frame>;
  if (!session) return <Frame><p className="quiet">Opening…</p></Frame>;
  if (session.needsSetup) return <Frame><Setup onDone={refresh} /></Frame>;
  if (!session.signedIn || !tablet) return <Frame><SignIn onDone={refresh} /></Frame>;

  const planner = hash.match(/^#\/planner\/([^/]+)$/)?.[1];
  const place = hash === '#/sent' ? 'sent' : hash === '#/tablet' || !tablet.paired ? 'tablet' : 'gallery';
  const link = (to: string, name: string, label: string) => <a href={to} aria-current={place === name ? 'page' : undefined}>{label}</a>;
  return (
    <Frame nav={<nav aria-label="Main">
      {link('#/', 'gallery', 'Gallery')}{link('#/sent', 'sent', 'Sent')}{link('#/tablet', 'tablet', 'Tablet')}
      <button className="link" onClick={() => { void api.logout().catch(() => {}).then(refresh); }}>Sign out</button>
    </nav>}>
      {place === 'sent' ? <Sent />
        : place === 'tablet' ? <Pair tablet={tablet} onChange={refresh} />
          : planner ? <Planner key={planner} galleryId={decodeURIComponent(planner)} model={tablet.model} onUnpaired={refresh} />
            : <Browse />}
    </Frame>
  );
}

const Frame = ({ nav, children }: { nav?: React.ReactNode; children: React.ReactNode }) => (
  <>
    <header><a className="brand" href="#/"><img src="/favicon.svg" alt="" width="24" height="24" />Companion</a>{nav}</header>
    <main>{children}</main>
  </>
);

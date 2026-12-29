import React, { useState } from 'react';
import { api } from '../api';
import type { Tablet } from '../App';
import { ActionForm, Field, messageOf, Problem } from '../ui';
import { TABLETS } from '../variants';

const DEVICES = 'https://my.remarkable.com/';

function ModelSelect({ value, onChange, ...rest }: { value: string; onChange(model: string): void; id?: string }) {
  return (
    <select {...rest} value={value} onChange={event => onChange(event.target.value)}>
      {TABLETS.map(tablet => <option key={tablet.id} value={tablet.id}>{tablet.name}{tablet.also ? ` · ${tablet.also}` : ''}</option>)}
    </select>
  );
}

export function Pair({ tablet, onChange }: { tablet: Tablet; onChange(): Promise<void> }) {
  return tablet.paired ? <Paired tablet={tablet} onChange={onChange} /> : <PairForm model={tablet.model} onChange={onChange} />;
}

function PairForm({ model: known, onChange }: { model: string | null; onChange(): Promise<void> }) {
  const [code, setCode] = useState(''), [model, setModel] = useState(known ?? TABLETS[0].id);
  return (
    <section className="narrow">
      <h1>Pair your reMarkable</h1>
      <div className="notice">
        <p>Pairing gives this server access to your whole reMarkable account. reMarkable does not seem to offer anything narrower.</p>
        <p>The companion looks through your files' names and details, and adds new files. It does not open what you wrote, and it has no code to change or delete anything. Your access stays on this server.</p>
      </div>
      <ActionForm submit="Pair" action={async () => { await api.setModel(model); await api.pair(code.trim()); window.location.hash = '#/'; await onChange(); }}>
        <Field label="Your tablet" hint="Versions made for it are shown first."><ModelSelect value={model} onChange={setModel} /></Field>
        <Field label="One-time code" hint={<>Get one at <a href="https://my.remarkable.com/device/browser/connect" target="_blank" rel="noreferrer">my.remarkable.com</a>. It has 8 letters.</>}>
          <input value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
        </Field>
      </ActionForm>
    </section>
  );
}

function Paired({ tablet, onChange }: { tablet: Tablet; onChange(): Promise<void> }) {
  const [problem, setProblem] = useState('');
  const attempt = async (work: () => Promise<unknown>) => {
    setProblem('');
    try { await work(); await onChange(); } catch (error) { setProblem(messageOf(error)); }
  };
  return (
    <section className="narrow">
      <h1>Your tablet</h1>
      <p>Paired. Planners you send appear after the tablet's next sync.</p>
      <Field label="Model" hint="Versions made for it are shown first.">
        <ModelSelect value={tablet.model ?? TABLETS[0].id} onChange={model => { void attempt(() => api.setModel(model)); }} />
      </Field>
      <h2>Unpair</h2>
      <p>This server forgets its access straight away. To end the access itself, also remove the device at <a href={DEVICES} target="_blank" rel="noreferrer">my.remarkable.com</a>. It is listed as a desktop app on Linux.</p>
      {problem && <Problem>{problem}</Problem>}
      <button onClick={() => { void attempt(api.unpair); }}>Unpair</button>
    </section>
  );
}

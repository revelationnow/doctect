import React, { useState } from 'react';
import { api } from '../api';
import { ActionForm, Field } from '../ui';

export function Setup({ onDone }: { onDone(): Promise<void> }) {
  const [code, setCode] = useState(''), [password, setPassword] = useState('');
  return (
    <section className="narrow">
      <h1>Set up your companion</h1>
      <p>It sends planners from the PDF Architect gallery to your reMarkable.</p>
      <ActionForm submit="Set password" action={async () => { await api.setup(code.trim(), password); await onDone(); }}>
        <Field label="Setup code" hint="Printed in the server's log when it started. It proves the server is yours.">
          <input value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
        </Field>
        <Field label="New password" hint="At least 10 characters.">
          <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" minLength={10} required />
        </Field>
      </ActionForm>
    </section>
  );
}

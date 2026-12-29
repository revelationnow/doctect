import React, { useState } from 'react';
import { api } from '../api';
import { ActionForm, Field } from '../ui';

export function SignIn({ onDone }: { onDone(): Promise<void> }) {
  const [password, setPassword] = useState('');
  return (
    <section className="narrow">
      <h1>Sign in</h1>
      <ActionForm submit="Sign in" action={async () => { await api.login(password); await onDone(); }}>
        <Field label="Password">
          <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required />
        </Field>
      </ActionForm>
    </section>
  );
}
